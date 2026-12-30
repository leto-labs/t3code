import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LiveVoiceEvent, LiveVoiceHandoffConfig } from "@t3tools/contracts/liveVoice";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Option from "effect/Option";
import { describe, expect, it, vi } from "vite-plus/test";

import { BearerConnectionTarget } from "../connection/model.ts";
import type { EnvironmentCatalogState } from "../state/connections.ts";
import { LiveVoiceCall } from "./call.ts";
import { createLiveVoiceCaptions } from "./captions.ts";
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
    setPlaybackMuted: vi.fn((_muted: boolean) => undefined),
    setMicrophoneMuted: vi.fn((_muted: boolean) => undefined),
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
  const catalogs = new Map<EnvironmentId, (catalog: EnvironmentCatalogState) => void>();
  const unfollow = vi.fn();
  const stopMeter = vi.fn();
  let catalog = environmentCatalog();
  const order: string[] = [];
  let calls = 0;
  let attempts = 0;
  let pendingMedia: ReturnType<typeof fakeMedia> | null = null;
  const platform = {
    selectModel: vi.fn(),
    newAttemptId: () => `attempt-${++attempts}`,
    acquireMedia: vi.fn(async (_signal: AbortSignal) => {
      pendingMedia = fakeMedia();
      return pendingMedia;
    }),
    createPeer: vi.fn((events: LiveVoicePeerEvents) => {
      const peer = fakePeer();
      legs.push({ target: lastTarget!, peer, media: pendingMedia!, events });
      return peer;
    }),
    startMeter: vi.fn((_stream: string, _onLevel: (level: number) => void) => stopMeter),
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
        onCatalog: (catalog: EnvironmentCatalogState) => void,
      ) => {
        serverState.set(id, onState);
        links.set(id, onLink);
        catalogs.set(id, onCatalog);
        onCatalog(catalog);
        return () => {
          catalogs.delete(id);
          unfollow();
        };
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
  const setCatalog = (next: EnvironmentCatalogState) => {
    catalog = next;
    for (const listener of catalogs.values()) listener(catalog);
  };
  return {
    registry,
    dropped,
    platform,
    legs,
    leg,
    view,
    unfollow,
    emit,
    setState,
    order,
    setLink,
    setCatalog,
    stopMeter,
  };
}

function environmentCatalog(
  status: "enabled" | "disabled" | "removed" = "enabled",
  platformManaged = false,
): EnvironmentCatalogState {
  const ids = status === "removed" ? [environmentB] : [environmentA, environmentB];
  return {
    isReady: true,
    entries: new Map(
      ids.map((environmentId) => [
        environmentId,
        {
          target: new BearerConnectionTarget({
            environmentId,
            connectionId: environmentId,
            label: environmentId,
          }),
          profile: Option.none(),
          enabled: environmentId !== environmentA || status !== "disabled",
          ...(platformManaged && environmentId === environmentA ? { platformManaged: true } : {}),
        },
      ]),
    ),
  };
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

/** A live call, what both sides say on it, and the microphone, on a clock the test moves. */
async function talk() {
  vi.useFakeTimers();
  const context = setup();
  const readPlaybackLevel = vi.fn(async () => 0);
  context.platform.createPeer.mockImplementationOnce((events) => {
    const peer = { ...fakePeer(), readPlaybackLevel };
    context.legs.push({
      target: request(environmentA, threadA),
      peer,
      media: fakeMedia(),
      events,
    });
    return peer;
  });
  const { registry, legs, platform, setState } = context;
  await registry.start(request(environmentA, threadA));
  const { peer, events } = legs[0]!;
  const onLevel = platform.startMeter.mock.calls[0]![1] as (
    level: number,
    loudness?: number,
  ) => void;
  let state = reduceLiveVoiceEvent(EMPTY_LIVE_VOICE_SERVER_STATE, {
    type: "snapshot",
    calls: [{ threadId: threadA, callId: "call-1", status: "active", handoffs: [] }],
  });
  const tell = (event: LiveVoiceEvent) => {
    state = reduceLiveVoiceEvent(state, event);
    setState(environmentA, state);
  };
  setState(environmentA, state);
  let finished = 0;
  return {
    ...context,
    peer,
    events,
    readPlaybackLevel,
    tell,
    say: (role: "user" | "assistant", text: string) =>
      tell({ type: "transcript", threadId: threadA, callId: "call-1", role, text, done: false }),
    finish: (role: "user" | "assistant", text: string) =>
      tell({
        type: "transcript",
        threadId: threadA,
        callId: "call-1",
        role,
        text,
        done: true,
        messageId: MessageId.make(`row-${(finished += 1)}`),
      }),
    /** The microphone every 50 ms, as the web's meter reads it. */
    mic: async (loudness: number, ms: number) => {
      for (let at = 0; at < ms; at += 50) {
        await vi.advanceTimersByTimeAsync(50);
        onLevel(loudness, loudness);
      }
    },
    muted: () => peer.setPlaybackMuted.mock.lastCall?.[0] ?? false,
    [Symbol.dispose]: () => vi.useRealTimers(),
  };
}

describe("what a Codex call is doing", () => {
  it("follows a turn with work and an interruption, by voice and words", async () => {
    using call = await talk();
    const { registry, tell } = call;
    const seen: string[] = [];
    const follow = () => {
      const activity = registry.getActivity(request(environmentA, threadA));
      if (seen.at(-1) !== activity) seen.push(activity);
    };
    registry.subscribe(follow);
    const handoff = (id: string, text: string, done: boolean) =>
      tell({
        type: "handoff",
        threadId: threadA,
        callId: "call-1",
        handoffId: id,
        kind: "handoff",
        text,
        done,
      });
    follow();
    call.say("user", " Run the tests");
    handoff("tests", "", false);
    call.finish("user", "Run the tests");
    expect(seen).toEqual(["listening", "thinking"]);
    // A result is there a moment before the call begins to say it.
    handoff("tests", "All of them pass.", true);
    await call.mic(0, 500);
    call.readPlaybackLevel.mockResolvedValue(0.2);
    call.say("assistant", "All of them");
    call.finish("assistant", "All of them pass.");
    // The words are here before the voice is over.
    await call.mic(0, 2_000);
    expect(seen).toEqual(["listening", "thinking", "speaking"]);

    await call.mic(0.4, 300);
    expect(seen).toEqual(["listening", "thinking", "speaking", "listening"]);
    call.say("user", "And the linter");
    handoff("linter", "", false);
    call.finish("user", "And the linter");
    call.say("assistant", "Sure, running it.");
    call.finish("assistant", "Sure, running it.");
    call.readPlaybackLevel.mockResolvedValue(0);
    await call.mic(0, 1_000);
    expect(seen.slice(4)).toEqual(["thinking", "speaking", "thinking"]);
    handoff("linter", "", true);
    expect(seen.at(-1)).toBe("listening");
  });
});

describe("a Codex call that was held in the middle of a reply", () => {
  it("speaks again only once something plays, though the words never end", async () => {
    using call = await talk();
    const on = request(environmentA, threadA);
    const captions = createLiveVoiceCaptions(call.registry, on);
    using _captions = { [Symbol.dispose]: captions.subscribe(() => undefined) };
    call.readPlaybackLevel.mockResolvedValue(0.2);
    call.say("assistant", "The build runs in three steps");
    expect(call.registry.getActivity(on)).toBe("speaking");
    expect(captions.getSnapshot().reply).toBe("The build runs in three steps");
    // The words of that reply go with its voice.
    await call.mic(0.4, 300);
    expect(call.registry.getActivity(on)).toBe("listening");
    expect(captions.getSnapshot()).toEqual({ user: "", reply: "" });

    call.readPlaybackLevel.mockResolvedValue(0);
    call.registry.setHeld(on, true);
    call.registry.setHeld(on, false);
    expect(call.registry.getActivity(on)).toBe("listening");
    await call.mic(0, 2_000);
    expect(call.registry.getActivity(on)).toBe("listening");

    call.readPlaybackLevel.mockResolvedValue(0.2);
    call.say("assistant", " and then deploys");
    await call.mic(0, 500);
    expect(call.registry.getActivity(on)).toBe("speaking");
    call.readPlaybackLevel.mockResolvedValue(0);
    await call.mic(0, 1_000);
    expect(call.registry.getActivity(on)).toBe("listening");
  });
});

describe("barge-in", () => {
  it("lets a reply be heard again when the user mutes a voice that nothing has confirmed", async () => {
    using call = await talk();
    call.say("assistant", "First, the fee table");
    await call.mic(0.3, 300);
    expect(call.muted()).toBe(true);
    // The meter stops with the microphone, so it cannot tell that the voice is over.
    call.registry.setMicrophoneMuted(request(environmentA, threadA), true);
    expect(call.muted()).toBe(false);
  });

  it("keeps the speaker on when the user mutes while the call finds out if it is heard", async () => {
    using call = await talk();
    const level = Promise.withResolvers<number>();
    call.readPlaybackLevel.mockReturnValueOnce(level.promise);
    call.events.onSpeech?.("started");
    await vi.advanceTimersByTimeAsync(300);
    expect(call.readPlaybackLevel).toHaveBeenCalled();
    call.registry.setMicrophoneMuted(request(environmentA, threadA), true);
    level.resolve(0.5);
    await vi.advanceTimersByTimeAsync(0);
    expect(call.muted()).toBe(false);
  });

  it("silences a reply for good once the user's voice lasts, and not for a click", async () => {
    using call = await talk();
    call.say("assistant", "First, the fee table");
    await call.mic(0.6, 50);
    await call.mic(0, 300);
    expect(call.peer.setPlaybackMuted).not.toHaveBeenCalled();
    await call.mic(0.3, 200);
    expect(call.muted()).toBe(false);
    await call.mic(0.3, 50);
    expect(call.peer.setPlaybackMuted.mock.calls).toEqual([[true]]);
    expect(call.leg(environmentA, threadA).media.tracks[0]!.enabled).toBe(true);
    expect(call.peer.sendRealtimeEvent).not.toHaveBeenCalled();
    await call.mic(0, 500);
    call.say("user", "Wait, not that one");
    expect(call.peer.sendRealtimeEvent).not.toHaveBeenCalled();
    // The call goes on with the same sentence, as Codex splits it.
    call.finish("assistant", "First, the fee table");
    call.say("assistant", " which holds every venue");
    call.finish("user", "Wait, not that one");
    call.finish("assistant", " which holds every venue");
    call.say("assistant", " Mm-hmm.");
    expect(call.muted()).toBe(true);
    call.finish("assistant", " Mm-hmm.");
    call.say("assistant", " ");
    expect(call.muted()).toBe(true);
    call.say("assistant", "Sure, the venue list then.");
    expect(call.peer.setPlaybackMuted.mock.calls).toEqual([[true], [false]]);
    expect(call.peer.hold).not.toHaveBeenCalled();
  });

  it("hears an interruption in the first real words, and never in an okay", async () => {
    using call = await talk();
    await call.mic(0, 50);
    call.say("assistant", "The build runs in three");
    for (const words of [" Mm", "-hmm.", " Okay", ", yeah.", " Got", " it."]) {
      await call.mic(0.08, 50);
      call.say("user", words);
    }
    expect(call.peer.setPlaybackMuted).not.toHaveBeenCalled();
    call.finish("user", "Mm-hmm. Okay, yeah. Got it.");
    await call.mic(0.08, 50);
    call.say("user", "Hang");
    expect(call.peer.setPlaybackMuted.mock.calls).toEqual([[true]]);
    expect(call.peer.sendRealtimeEvent).not.toHaveBeenCalled();
  });

  it("brings the reply back when a loud voice turns out to say only okay", async () => {
    using call = await talk();
    call.say("assistant", "The build runs in three");
    await call.mic(0.4, 300);
    expect(call.muted()).toBe(true);
    call.say("user", " Okay.");
    call.finish("user", "Okay.");
    expect(call.muted()).toBe(false);
    expect(call.peer.sendRealtimeEvent).not.toHaveBeenCalled();
  });

  it.each([
    [[" O", "kay"], "Okay."],
    [["Mm", "-", "hm", "m"], "Mm-hmm."],
    [[" G", "ot", " i", "t"], "Got it."],
    [[" Y"], "Yeah."],
    // Codex can add it to what the user had said before.
    [[" O", "k"], "Run the tests. Okay."],
  ])("restores playback for an okay that arrives in pieces: %j", async (pieces, finished) => {
    using call = await talk();
    call.say("assistant", "The build runs in three");
    await call.mic(0.4, 300);
    for (const piece of pieces) {
      call.say("user", piece);
      expect(call.muted()).toBe(true);
    }
    call.finish("user", finished);
    expect(call.muted()).toBe(false);
    expect(call.peer.sendRealtimeEvent).not.toHaveBeenCalled();
  });

  it.each([
    [[" O", "pen"], undefined],
    [[" Okay", ", h", "old"], undefined],
    [[" O"], "Open it."],
    [[" Go"], "Go."],
  ])("keeps playback muted once %j can be no okay anymore", async (pieces, finished) => {
    using call = await talk();
    call.say("assistant", "The build runs in three");
    await call.mic(0.4, 300);
    for (const piece of pieces) {
      call.say("user", piece);
    }
    if (finished !== undefined) call.finish("user", finished);
    await call.mic(0, 1_600);
    expect(call.muted()).toBe(true);
    expect(call.peer.sendRealtimeEvent).not.toHaveBeenCalled();
  });

  it.each(["is timed", "is being measured"])(
    "a voice that %s when a new reply begins does not silence that one",
    async (what) => {
      using call = await talk();
      const receive = (frame: unknown) =>
        readLiveVoiceMediaEvent(JSON.stringify(frame), call.events, {});
      if (what === "is timed") call.say("assistant", "The first of many");
      const level = Promise.withResolvers<number>();
      call.readPlaybackLevel.mockReturnValue(level.promise);
      receive({ type: "input_audio_buffer.speech_started", item_id: "one" });
      await vi.advanceTimersByTimeAsync(what === "is timed" ? 100 : 250);
      receive({ type: "response.created", response: { id: "new" } });
      level.resolve(0.4);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(call.peer.setPlaybackMuted).not.toHaveBeenCalled();
      expect(call.peer.sendRealtimeEvent).not.toHaveBeenCalled();
    },
  );

  it("stops for a voice that insists, before any of its words arrive", async () => {
    using call = await talk();
    call.say("assistant", "The build runs in three");
    await call.mic(0.5, 1_600);
    await call.mic(0, 1_600);
    expect(call.muted()).toBe(true);
    expect(call.peer.sendRealtimeEvent).not.toHaveBeenCalled();
  });

  it("recovers from hearing itself and learns how loud it is", async () => {
    using call = await talk();
    call.say("assistant", "The build runs in three");
    // The laptop's own speaker, through what echo cancellation leaves: 0.04 with a gain of 4.
    await call.mic(0.16, 250);
    expect(call.muted()).toBe(true);
    // With the speaker silent there is nothing left to hear.
    await call.mic(0, 1_600);
    expect(call.muted()).toBe(false);
    await call.mic(0.16, 5_000);
    expect(call.peer.setPlaybackMuted.mock.calls).toEqual([[true], [false]]);
    expect(call.peer.sendRealtimeEvent).not.toHaveBeenCalled();
    await call.mic(0.4, 250);
    expect(call.muted()).toBe(true);
  });

  it("restores playback after a low noise that goes on while the speaker is silent", async () => {
    using call = await talk();
    call.say("assistant", "The build runs in three");
    await call.mic(0.16, 6_000);
    await call.mic(0, 1_600);
    expect(call.muted()).toBe(false);
    expect(call.peer.sendRealtimeEvent).not.toHaveBeenCalled();
  });

  it.each<readonly [string, (call: Awaited<ReturnType<typeof talk>>) => void]>([
    [
      "that begins with a small letter",
      (call) => {
        call.say("assistant", "npm test passes.");
        call.finish("assistant", "npm test passes.");
      },
    ],
    [
      "whose words come only once it is complete",
      (call) => call.finish("assistant", "eslint is clean."),
    ],
    [
      "that only reads back what the thread shows",
      (call) =>
        call.tell({
          type: "transcript",
          threadId: threadA,
          callId: "call-1",
          role: "assistant",
          text: "",
          done: true,
        }),
    ],
    [
      "that Codex v3 announces without an id",
      (call) => readLiveVoiceMediaEvent('{"type":"turn.created"}', call.events, {}),
    ],
    [
      "that the provider announces",
      (call) =>
        readLiveVoiceMediaEvent(
          JSON.stringify({ type: "response.created", response: { id: "resp-2" } }),
          call.events,
          { latestResponse: "resp-1" },
        ),
    ],
  ])("hears a later reply %s", async (_, reply) => {
    using call = await talk();
    call.say("assistant", "First, the fee table");
    await call.mic(0.4, 300);
    call.say("user", "Stop, run the tests");
    call.finish("assistant", "First, the fee table");
    call.finish("user", "Stop, run the tests");
    call.say("assistant", " which holds every venue");
    call.finish("assistant", " which holds every venue");
    expect(call.muted()).toBe(true);
    await call.mic(0, 6_000);
    expect(call.muted()).toBe(true);
    reply(call);
    expect(call.muted()).toBe(false);
  });

  it("hears a reply that begins with a small letter after a sentence that had ended", async () => {
    using call = await talk();
    call.say("assistant", "All of it passed.");
    await call.mic(0.4, 300);
    call.say("user", "And the linter");
    call.finish("assistant", "All of it passed.");
    call.say("assistant", "eslint is clean too");
    expect(call.muted()).toBe(false);
  });

  it("tells a new reply on the data channel from more of the same one", async () => {
    using call = await talk();
    const onReply = vi.fn();
    const state = {};
    const receive = (frame: unknown) =>
      readLiveVoiceMediaEvent(JSON.stringify(frame), { ...call.events, onReply }, state);
    // The end of a reply that began before this client listened.
    receive({ type: "response.done", response: { id: "zero" } });
    expect(onReply).not.toHaveBeenCalled();
    receive({ type: "response.created", response: { id: "one" } });
    receive({ type: "output_audio_buffer.started", response_id: "one" });
    receive({ type: "response.output_audio.delta", response_id: "one" });
    expect(onReply).toHaveBeenCalledOnce();
    // The first event of a reply can be any of them.
    receive({ type: "response.private_text.delta", response_id: "fake" });
    expect(onReply).toHaveBeenCalledOnce();
    receive({ type: "output_audio.playback.started", response_id: "two" });
    receive({ type: "response.started", response: { id: "two" } });
    receive({ type: "response.completed", response: { id: "two" } });
    receive({ type: "output_audio.playback.stopped", response_id: "two" });
    expect(onReply).toHaveBeenCalledTimes(2);
    receive({ type: "turn.created", turn: { id: "three" } });
    receive({ type: "turn.delta", turn_id: "three" });
    receive({ type: "output_transcript.added", turn_id: "three" });
    receive({ type: "turn.done", turn_id: "three" });
    expect(onReply).toHaveBeenCalledTimes(3);
    receive({ type: "turn.delta", turn_id: "four" });
    expect(onReply).toHaveBeenCalledTimes(4);
  });

  it("does not take the late words of a question for an interruption of its answer", async () => {
    using call = await talk();
    await call.mic(0.4, 1_000);
    await call.mic(0, 400);
    call.say("assistant", "It has work that is not merged.");
    await call.mic(0, 200);
    call.say("user", "What about the old branch");
    expect(call.peer.setPlaybackMuted).not.toHaveBeenCalled();
  });

  it("does not take the end of a question for an interruption of its answer", async () => {
    using call = await talk();
    await call.mic(0.4, 1_000);
    call.say("assistant", "It has work");
    await call.mic(0.4, 150);
    await call.mic(0, 300);
    expect(call.peer.setPlaybackMuted).not.toHaveBeenCalled();
    await call.mic(0.4, 250);
    expect(call.muted()).toBe(true);
  });

  it("silences what still plays after all of its words have arrived", async () => {
    using call = await talk();
    call.say("assistant", "A long answer.");
    call.finish("assistant", "A long answer.");
    await call.mic(0.4, 400);
    // Nothing plays, so the user is only asking.
    expect(call.peer.setPlaybackMuted).not.toHaveBeenCalled();
    await call.mic(0, 400);
    call.readPlaybackLevel.mockResolvedValue(0.2);
    await call.mic(0.4, 300);
    expect(call.muted()).toBe(true);
  });

  it.each(["a new result", "Resume after a hold"])("ends the silence with %s", async (what) => {
    using call = await talk();
    const target = request(environmentA, threadA);
    const handoff = {
      type: "handoff",
      threadId: threadA,
      callId: "call-1",
      handoffId: "work",
      kind: "handoff",
      text: "",
      done: false,
    } satisfies LiveVoiceEvent;
    call.tell(handoff);
    call.say("assistant", "Let me tell you more");
    await call.mic(0.4, 300);
    expect(call.muted()).toBe(true);
    if (what === "a new result") {
      const result = { ...handoff, text: "The tests pass.", done: true, deliveredByServer: true };
      // While the old reply goes on, the result is not what would be heard.
      call.tell({ ...result, handoffId: "other", done: false });
      call.tell({ ...result, handoffId: "other" });
      expect(call.muted()).toBe(true);
      call.finish("assistant", "Let me tell you more");
      call.tell(result);
    } else {
      call.registry.setHeld(target, true);
      expect(call.muted()).toBe(true);
      call.registry.setHeld(target, false);
    }
    expect(call.muted()).toBe(false);
  });

  it("counts data channel events by name, and nothing else of them", async () => {
    using call = await talk();
    const reportTiming = vi.fn();
    Object.assign(call.platform, { reportTiming });
    const { registry, legs } = call;
    await registry.start(request(environmentB, threadB));
    const { events } = legs.at(-1)!;
    const receive = (frame: unknown) => readLiveVoiceMediaEvent(JSON.stringify(frame), events, {});
    receive({ type: "response.audio.delta", delta: "secret" });
    receive({ type: "response.audio.delta", delta: "secret" });
    receive({ item: { type: "secret.path" }, type: "response.audio.delta" });
    receive({ type: "input_audio.paused", text: "secret" });
    receive({ type: "delegation.created", item: { text: "secret" } });
    receive({ type: "session.private_text" });
    receive({ type: "response.private_text.delta" });
    readLiveVoiceMediaEvent('{"type":"secret.path"', events, {});
    await registry.stop(request(environmentB, threadB));
    expect(reportTiming).toHaveBeenCalledExactlyOnceWith(environmentB, {
      attemptId: "attempt-2",
      media: {
        events: {
          "response.audio.delta": 3,
          "input_audio.paused": 1,
          "delegation.created": 1,
          unknown: 3,
        },
        bargeIns: 0,
      },
    });
  });
});

it("follows the provider's own speech events, once they last", async () => {
  using call = await talk();
  const receive = (type: string) =>
    readLiveVoiceMediaEvent(JSON.stringify({ type, item_id: "one" }), call.events, {});
  call.say("assistant", "The first of many");
  receive("input_audio_buffer.speech_started");
  await vi.advanceTimersByTimeAsync(150);
  receive("input_audio_buffer.speech_stopped");
  await vi.advanceTimersByTimeAsync(500);
  expect(call.muted()).toBe(false);
  receive("input_audio.speech_started");
  await vi.advanceTimersByTimeAsync(200);
  expect(call.muted()).toBe(true);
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
  it.each(["removed", "disabled"] as const)(
    "immediately ends all calls in an environment that is %s",
    async (status) => {
      const { registry, dropped, platform, leg, view, setCatalog, stopMeter, unfollow } = setup();
      const held = request(environmentA, threadA);
      const active = request(environmentA, threadB);
      const other = request(environmentB, threadC);
      await registry.start(held);
      await registry.start(active);
      await registry.start(other);
      expect(view(environmentA, threadA)?.state).toBe("held");
      stopMeter.mockClear();
      const pendingStop = Promise.withResolvers<undefined>();
      const stopSent = Promise.withResolvers<void>();
      platform.stop.mockImplementation(() => {
        if (platform.stop.mock.calls.length === 2) stopSent.resolve();
        return pendingStop.promise;
      });

      setCatalog(environmentCatalog(status));

      expect(Array.from(registry.getSnapshot().keys())).toEqual([
        liveVoiceKey(environmentB, threadC),
      ]);
      for (const threadId of [threadA, threadB]) {
        const { peer, media } = leg(environmentA, threadId);
        expect(peer.close).toHaveBeenCalledOnce();
        expect(media.tracks[0]?.stop).toHaveBeenCalledOnce();
        expect(peer.resume).not.toHaveBeenCalled();
      }
      expect(stopMeter).toHaveBeenCalledOnce();
      expect(unfollow).toHaveBeenCalledOnce();
      expect(leg(environmentB, threadC).media.tracks[0]?.stop).not.toHaveBeenCalled();
      expect(view(environmentB, threadC)?.state).toBe("active");
      expect(dropped.size).toBe(0);
      expect(platform.reportDropped).not.toHaveBeenCalled();
      await stopSent.promise;
      expect(platform.stop.mock.calls).toEqual([
        [{ ...held, attemptId: "attempt-1" }],
        [{ ...active, attemptId: "attempt-2" }],
      ]);
      pendingStop.resolve(undefined);
    },
  );

  it.each(["removed", "disabled"] as const)(
    "cancels microphone acquisition when the environment is %s while connecting",
    async (status) => {
      const { registry, dropped, platform, setCatalog, unfollow } = setup();
      const target = request(environmentA, threadA);
      const key = liveVoiceKey(environmentA, threadA);
      const pendingMedia = Promise.withResolvers<ReturnType<typeof fakeMedia>>();
      platform.acquireMedia.mockReturnValueOnce(pendingMedia.promise);
      dropped.set(key, "old-call");
      const starting = registry.start(target);

      setCatalog(environmentCatalog(status));

      expect(registry.getSnapshot().has(key)).toBe(false);
      expect(unfollow).toHaveBeenCalledOnce();
      expect(dropped.has(key)).toBe(false);
      expect(platform.acquireMedia.mock.calls[0]?.[0].aborted).toBe(true);
      const media = fakeMedia();
      pendingMedia.resolve(media);
      await expect(starting).resolves.toBeUndefined();
      expect(media.tracks[0]?.stop).toHaveBeenCalledOnce();
      expect(platform.createPeer).not.toHaveBeenCalled();
      expect(platform.start).not.toHaveBeenCalled();
      expect(platform.stop).toHaveBeenCalledExactlyOnceWith({ ...target, attemptId: "attempt-1" });
      expect(platform.reportDropped).not.toHaveBeenCalled();
    },
  );

  it("keeps the call through a link outage and a catalog reload", async () => {
    const { registry, platform, leg, view, setLink, setCatalog } = setup();
    await registry.start(request(environmentA, threadA));
    setLink(environmentA, false);
    setCatalog({ isReady: false, entries: new Map() });
    expect(view(environmentA, threadA)).toMatchObject({ state: "active", reconnecting: true });

    setCatalog(environmentCatalog());
    setLink(environmentA, true);
    expect(view(environmentA, threadA)).toMatchObject({ state: "active", reconnecting: false });
    expect(leg(environmentA, threadA).media.tracks[0]?.stop).not.toHaveBeenCalled();
    expect(platform.stop).not.toHaveBeenCalled();
  });

  it("keeps a desktop backend's call through a discovery gap and ends it on explicit shutdown", async () => {
    const { registry, platform, leg, view, setCatalog, setLink } = setup();
    setCatalog(environmentCatalog("enabled", true));
    await registry.start(request(environmentA, threadA));
    await registry.start(request(environmentB, threadB));
    const { media } = leg(environmentA, threadA);
    setLink(environmentA, false);
    setCatalog(environmentCatalog("removed"));
    expect(view(environmentA, threadA)?.reconnecting).toBe(true);
    expect(media.tracks[0]?.stop).not.toHaveBeenCalled();

    registry.endEnvironments(({ platformManaged }) => platformManaged === true);
    expect(view(environmentA, threadA)).toBeUndefined();
    expect(media.tracks[0]?.stop).toHaveBeenCalledOnce();
    expect(view(environmentB, threadB)?.state).toBe("active");
    expect(platform.reportDropped).not.toHaveBeenCalled();
  });

  it("never acquires the microphone if the catalog already shows the environment is off", async () => {
    const { registry, platform, setCatalog, unfollow } = setup();
    setCatalog(environmentCatalog("disabled"));
    await registry.start(request(environmentA, threadA));
    expect(platform.acquireMedia).not.toHaveBeenCalled();
    expect(registry.getSnapshot().size).toBe(0);
    expect(unfollow).toHaveBeenCalledOnce();

    setCatalog(environmentCatalog());
    await registry.start(request(environmentA, threadA));
    expect(registry.getSnapshot().size).toBe(1);
  });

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

    // Muting only the microphone outlasts a hold.
    registry.setMicrophoneMuted(target, true);
    registry.setHeld(target, true);
    registry.setHeld(target, false);
    expect(media.tracks[0]?.enabled).toBe(false);
    expect(view(environmentA, threadA)).toMatchObject({ state: "active", microphoneMuted: true });
    registry.setMicrophoneMuted(target, false);
    // A phone that is locked now runs no timer here.
    expect(peer.setMicrophoneMuted.mock.calls).toEqual([[true], [false]]);
    expect(media.tracks[0]?.enabled).toBe(false);
    await vi.waitFor(() => expect(media.tracks[0]?.enabled).toBe(true));
  });

  it.each(["connects", "fails", "ends", "is held"] as const)(
    "chooses the microphone owner during overlapping starts when the last call %s",
    async (outcome) => {
      const { registry, platform, leg, view } = setup();
      const firstOffer = Promise.withResolvers<void>();
      const secondOffer = Promise.withResolvers<void>();
      const firstAnswer = Promise.withResolvers<{ callId: string; answerSdp: string }>();
      const secondAnswer = Promise.withResolvers<{ callId: string; answerSdp: string }>();
      platform.start
        .mockImplementationOnce(() => {
          firstOffer.resolve();
          return firstAnswer.promise;
        })
        .mockImplementationOnce(() => {
          secondOffer.resolve();
          return secondAnswer.promise;
        });
      const first = request(environmentA, threadA);
      const second = request(environmentA, threadB);
      const startingFirst = registry.start(first);
      await firstOffer.promise;
      const startingSecond = registry.start(second);
      await secondOffer.promise;

      const firstMic = leg(environmentA, threadA).media.tracks[0]!;
      const secondMic = leg(environmentA, threadB).media.tracks[0]!;
      if (outcome === "connects") {
        firstAnswer.resolve({ callId: "call-1", answerSdp: "answer-1" });
        await startingFirst;
        expect(view(environmentA, threadA)?.state).toBe("held");
        expect([firstMic.enabled, secondMic.enabled]).toEqual([false, true]);
        secondAnswer.resolve({ callId: "call-2", answerSdp: "answer-2" });
        await startingSecond;
        expect(view(environmentA, threadB)?.state).toBe("active");
        expect([firstMic.enabled, secondMic.enabled]).toEqual([false, true]);
        return;
      }

      const finishStop = Promise.withResolvers<undefined>();
      const failed =
        outcome === "fails" ? expect(startingSecond).rejects.toThrow("Start failed") : undefined;
      if (outcome === "fails") {
        const stopping = Promise.withResolvers<void>();
        platform.stop.mockImplementationOnce(() => {
          stopping.resolve();
          return finishStop.promise;
        });
        secondAnswer.reject(new Error("Start failed"));
        await stopping.promise;
      } else {
        secondAnswer.resolve({ callId: "call-2", answerSdp: "answer-2" });
        await startingSecond;
        if (outcome === "ends") await registry.stop(second);
        else registry.setHeld(second, true);
      }

      firstAnswer.resolve({ callId: "call-1", answerSdp: "answer-1" });
      await startingFirst;
      finishStop.resolve(undefined);
      await failed;
      expect(view(environmentA, threadA)?.state).toBe("active");
      expect(firstMic.enabled).toBe(true);
    },
  );

  it.each([
    { hold: "manual", outcome: "is held" },
    { hold: "automatic", outcome: "ends" },
  ])("keeps a $hold hold when the focused call $outcome", async ({ hold, outcome }) => {
    const { registry, leg, view } = setup();
    const first = request(environmentA, threadA);
    const second = request(environmentA, threadB);
    await registry.start(first);
    if (hold === "manual") registry.setHeld(first, true);
    await registry.start(second);
    expect(view(environmentA, threadA)?.state).toBe("held");
    expect(view(environmentA, threadB)?.state).toBe("active");

    if (outcome === "ends") await registry.stop(second);
    else registry.setHeld(second, true);

    const { media, peer } = leg(environmentA, threadA);
    expect(view(environmentA, threadA)?.state).toBe("held");
    expect(media.tracks[0]!.enabled).toBe(false);
    expect(peer.resume).not.toHaveBeenCalled();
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

  it("takes a Codex Live model pick once on the device that owns the call", async () => {
    const { registry, platform, emit } = setup();
    const target = { environmentId: environmentA, threadId: threadA };
    const passive = { ...target, threadId: threadB };
    await registry.start(request(environmentA, threadA));
    const modelPick = {
      commandId: CommandId.make("voice-model-pick"),
      selection: config("claude", "approval-required").modelSelection,
    };
    const updated = { type: "status", status: "active", callId: "call-1", modelPick } as const;
    const snapshot = {
      type: "snapshot",
      calls: [{ threadId: target.threadId, callId: "call-1", status: "active", handoffs: [] }],
    } as const;
    emit(environmentA, snapshot, {
      ...updated,
      threadId: passive.threadId,
      callId: "another-call",
    });
    expect(platform.selectModel).not.toHaveBeenCalled();
    emit(environmentA, snapshot, { ...updated, threadId: target.threadId });
    emit(environmentA, { ...snapshot, calls: [{ ...snapshot.calls[0], modelPick }] });
    expect(platform.selectModel).toHaveBeenCalledExactlyOnceWith(target, modelPick.selection);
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

  it.each(["open", "closed"] as const)(
    "uses the destination's settings on a move with its composer %s",
    async (composer) => {
      const { registry, platform, emit } = setup();
      const source = request(environmentA, threadA);
      const destination = request(environmentA, threadB);
      const tighter = config("codex", "approval-required");
      await registry.start(destination);
      await registry.start({ ...source, handoffConfig: config("codex", "full-access") });
      const on = (threadId: ThreadId, callId: string) =>
        ({ threadId, callId, status: "active", handoffs: [] }) as const;
      emit(environmentA, {
        type: "snapshot",
        calls: [on(threadA, "call-2"), on(threadB, "call-1")],
      });
      const closeComposer = registry.configure(destination, tighter);
      platform.configure.mockClear();
      if (composer === "closed") closeComposer();

      emit(environmentA, { type: "snapshot", calls: [on(threadB, "call-2")] });

      expect(platform.configure.mock.calls).toEqual(
        composer === "open" ? [[destination, tighter]] : [],
      );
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

  it("tells the server of a hold and an interruption, also after the connection was down", async () => {
    const { registry, platform, emit, setLink } = setup();
    const reportTiming = vi.fn();
    Object.assign(platform, { reportTiming });
    const target = request(environmentA, threadA);
    await registry.start(target);
    const told = () =>
      reportTiming.mock.calls.flatMap(([, { listening }]) => (listening ? [listening] : []));
    const says = (role: "user" | "assistant", text: string): LiveVoiceEvent => ({
      type: "transcript",
      threadId: threadA,
      callId: "call-1",
      role,
      text,
      done: false,
    });
    const started: LiveVoiceEvent = {
      type: "snapshot",
      calls: [{ threadId: threadA, callId: "call-1", status: "active", handoffs: [] }],
    };
    emit(environmentA, started, says("assistant", "The gateway takes"));
    emit(environmentA, started, says("assistant", "The gateway takes"), says("user", "Wait, why?"));
    expect(told()).toEqual(["interrupted"]);
    registry.setHeld(target, true);
    setLink(environmentA, false);
    registry.setHeld(target, false);
    setLink(environmentA, true);
    expect(told()).toEqual(["interrupted", "held", "live", "live"]);
    await registry.stop(target);
  });

  it("reports how long a step of a presentation took to be painted, once", async () => {
    const { registry, platform, emit } = setup();
    const reportTiming = vi.fn();
    Object.assign(platform, { reportTiming });
    using _date = vi.spyOn(Date, "now").mockReturnValue(5_000);
    using _now = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const target = request(environmentA, threadA);
    await registry.start(target);
    const cueId = "d1f01300-a297-461a-928e-048dd1d33514";
    const cue = { cueId, startedAtMs: 4_800, stageThreadId: threadA, stageRevision: 3 };
    const status = {
      type: "status",
      threadId: threadA,
      callId: "call-1",
      status: "active",
    } as const;
    const started: LiveVoiceEvent = {
      type: "snapshot",
      calls: [{ threadId: threadA, callId: "call-1", status: "active", handoffs: [] }],
    };
    emit(environmentA, started);
    // The Stage can be on screen before the call's own event says which step made it.
    registry.reportStagePaint(target, 3);
    const { calls } = [started, { ...status, cue }].reduce(
      reduceLiveVoiceEvent,
      EMPTY_LIVE_VOICE_SERVER_STATE,
    );
    expect(calls.get(threadA)).toMatchObject({ status: "active", cue });
    emit(environmentA, started, { ...status, cue });
    registry.reportStagePaint(target, 3);
    expect(reportTiming).toHaveBeenCalledExactlyOnceWith(environmentA, {
      attemptId: "attempt-1",
      cueId,
      cueStepToPaintMs: 200,
    });
    await registry.stop(target);
  });

  it("reports how long the app took to show the thread a request moved the call to", async () => {
    const { registry, platform, emit } = setup();
    const reportTiming = vi.fn();
    Object.assign(platform, { reportTiming });
    let now = 1_000;
    using _now = vi.spyOn(performance, "now").mockImplementation(() => now);
    await registry.start(request(environmentA, threadA));
    const handoffId = "d1f01300-a297-461a-928e-048dd1d33514";
    const callOn = (threadId: ThreadId, switchedThreadId?: ThreadId): LiveVoiceEvent => ({
      type: "snapshot",
      calls: [
        {
          threadId,
          callId: "call-1",
          status: "active",
          handoffs: [
            {
              handoffId: "handoff-1",
              kind: "handoff",
              text: "",
              done: false,
              timing: { handoffId, switchedThreadId },
            },
          ],
        },
      ],
    });
    emit(environmentA, callOn(threadA));
    emit(environmentA, callOn(threadB));
    now += 240;
    registry.reportThreadShown(request(environmentA, threadB));
    // Opening the thread again later is no part of the switch.
    now += 5_000;
    registry.reportThreadShown(request(environmentA, threadB));
    emit(environmentA, callOn(threadB, threadB));
    expect(reportTiming).toHaveBeenCalledExactlyOnceWith(environmentA, {
      handoffId,
      attemptId: "attempt-1",
      threadSwitchUiReadyMs: 240,
    });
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
    platform.stop.mockRejectedValueOnce(new Error("The environment is unreachable."));
    const stopping = registry.stop(target);
    leg(environmentA, threadA).events.onFailed();
    await stopping;
    expect(platform.reportDropped).not.toHaveBeenCalled();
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
