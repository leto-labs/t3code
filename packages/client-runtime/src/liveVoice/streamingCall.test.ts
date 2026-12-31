import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentAuthInvalidError } from "@t3tools/contracts/environmentHttp";
import { liveVoiceMessageId, type LiveVoiceHandoffConfig } from "@t3tools/contracts/liveVoice";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { StreamingVoiceEvent } from "@t3tools/contracts/streamingVoice";
import * as Option from "effect/Option";
import { describe, expect, it, vi } from "vite-plus/test";

import { BearerConnectionTarget, type PreparedConnection } from "../connection/model.ts";
import type { EnvironmentCatalogState } from "../state/connections.ts";
import { chosenLiveVoiceEngine } from "./accounts.ts";
import { createLiveVoiceCaptions, keepLiveVoiceExchange } from "./captions.ts";
import {
  createLiveVoiceRegistry,
  followLiveVoiceActivity,
  EMPTY_LIVE_VOICE_SERVER_STATE,
  liveVoiceKey,
  messagesAtWork,
  reduceLiveVoiceEvent,
  type LiveVoicePeerEvents,
  type LiveVoiceRow,
  type LiveVoicePlatform,
  type LiveVoiceTarget,
  type StreamingVoicePlatform,
} from "./registry.ts";
import type { StreamingVoiceAudio, StreamingVoiceAudioEvents } from "./streamingSession.ts";

const environmentId = EnvironmentId.make("environment");
const on = (threadId: string): LiveVoiceTarget => ({
  environmentId,
  threadId: ThreadId.make(threadId),
});
const config = (runtimeMode: LiveVoiceHandoffConfig["runtimeMode"]): LiveVoiceHandoffConfig => ({
  modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "opus" },
  runtimeMode,
  interactionMode: "default",
});
const request = { ...on("thread"), handoffConfig: config("full-access") };
const connection: PreparedConnection = {
  environmentId,
  label: "T3",
  httpBaseUrl: "https://example.test",
  socketUrl: "wss://example.test/ws",
  httpAuthorization: null,
  target: new BearerConnectionTarget({ environmentId, connectionId: "connection", label: "T3" }),
};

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
      listeners.set(type, (listeners.get(type) ?? new Set()).add(listener));
    },
    removeEventListener(type: string, listener: Listener) {
      listeners.get(type)?.delete(listener);
    },
    send: vi.fn<(frame: string | Uint8Array) => void>(),
    close: vi.fn(function (this: { readyState: number }) {
      this.readyState = 3;
    }),
    open() {
      this.readyState = 1;
      emit("open");
    },
    disconnect() {
      this.readyState = 3;
      emit("close");
    },
    event: (event: StreamingVoiceEvent) => emit("message", JSON.stringify(event)),
    binary: (bytes: number) => emit("message", new ArrayBuffer(bytes)),
    sent() {
      return this.send.mock.calls.map(([frame]) =>
        typeof frame === "string" ? JSON.parse(frame) : frame,
      );
    },
  };
}

/** The devices of one call. Its permission prompt stays open until the test answers it. */
function fakeDevices() {
  const microphone = Promise.withResolvers<{ stream: string; tracks: { enabled: boolean }[] }>();
  const track = { enabled: true, stop: vi.fn() };
  const audios: {
    audio: StreamingVoiceAudio & { readonly setMicrophoneMuted: ReturnType<typeof vi.fn> };
    events: StreamingVoiceAudioEvents;
  }[] = [];
  let paused = false;
  let fail = () => {};
  return {
    track,
    audios,
    allow: () => microphone.resolve({ stream: "microphone", tracks: [track] }),
    refuse: (error: Error) => microphone.reject(error),
    fail: () => fail(),
    isPaused: () => paused,
    open: {
      speechLanguage: "auto",
      microphone: microphone.promise as Promise<{ stream: string; tracks: (typeof track)[] }>,
      createAudio: vi.fn(
        (_stream: string, events: StreamingVoiceAudioEvents, onFailed: () => void) => {
          fail = onFailed;
          const queued = new Set<string>();
          const audio = {
            play: (replyId: string) => void queued.add(replyId),
            finish: () => {},
            setPaused: (next: boolean) => {
              paused = next;
            },
            setMuted: vi.fn<(muted: boolean) => void>(),
            setLowered: vi.fn<(lowered: boolean) => void>(),
            setMicrophoneMuted: vi.fn<(muted: boolean) => void>(),
            position: () => {
              const [replyId] = queued;
              return replyId === undefined ? null : { replyId, playedMs: 0 };
            },
            drop: (replyIds: ReadonlyArray<string>) =>
              replyIds.forEach((replyId) => queued.delete(replyId)),
            close: vi.fn(),
          };
          audios.push({ audio, events });
          return audio;
        },
      ),
      onConnected: vi.fn<(isAudible: () => boolean) => void>(),
      close: vi.fn(),
    },
  };
}

function setup({ client = "web", chosen = () => true }: Partial<Setup> = {}) {
  vi.useFakeTimers();
  const devices: ReturnType<typeof fakeDevices>[] = [];
  const sockets: ReturnType<typeof fakeSocket>[] = [];
  const peers: LiveVoicePeerEvents[] = [];
  let setCatalog = (_catalog: EnvironmentCatalogState) => {};
  let setLink = (_connected: boolean) => {};
  let setState: Parameters<LiveVoicePlatform<string>["followServerState"]>[1] = () => {};
  let attempts = 0;
  let isOnline = true;
  const streaming = {
    isChosen: chosen,
    areRepliesMuted: vi.fn(() => false),
    openDevices: vi.fn(() => {
      devices.push(fakeDevices());
      return devices.at(-1)!.open;
    }),
    getConnection: vi.fn<StreamingVoicePlatform<string>["getConnection"]>(() => connection),
    getUrl: vi.fn<StreamingVoicePlatform<string>["getUrl"]>(async () => {
      if (!isOnline) throw new Error("Failed to fetch");
      return "wss://example.test/ws/live-voice?wsTicket=ticket";
    }),
    createSocket: () => {
      sockets.push(fakeSocket());
      return sockets.at(-1)!;
    },
    reportTurnError: vi.fn<(target: LiveVoiceTarget, message: string) => void>(),
    reportFailed: vi.fn<(target: LiveVoiceTarget, error: Error) => void>(),
  } satisfies StreamingVoicePlatform<string>;
  const stopMeter = vi.fn();
  const platform = {
    ...(client === "web" ? { streaming } : {}),
    selectModel: vi.fn<NonNullable<LiveVoicePlatform<string>["selectModel"]>>(),
    newAttemptId: () => `9b4a81b2-7f47-4719-aba3-81941650000${(attempts += 1)}`,
    acquireMedia: async () => ({ tracks: [{ enabled: true, stop: () => {} }], stream: "codex" }),
    createPeer: (events) => {
      peers.push(events);
      return {
        addMedia: () => {},
        createOffer: async () => ({ sdp: "offer" }),
        setLocalDescription: async () => {},
        waitForIceGathering: async () => {},
        localDescriptionSdp: () => "offer",
        setRemoteDescription: async () => {},
        sendRealtimeEvent: () => {},
        setPlaybackMuted: () => {},
        hold: () => {},
        resume: () => {},
        close: () => {},
      };
    },
    startMeter: vi.fn(() => stopMeter),
    prepare: async () => {},
    start: vi.fn(async (_target: unknown, _input: { readonly rejoinOf?: string }) => ({
      callId: "codex-call",
      answerSdp: "answer",
    })),
    configure: vi.fn(async () => {}),
    sendText: vi.fn(async () => {}),
    stop: async () => {},
    followServerState: (_id, onState, onLink, onCatalog) => {
      setState = onState;
      setLink = onLink;
      setCatalog = onCatalog;
      onCatalog(catalog("on"));
      return () => {};
    },
    reportDropped: vi.fn<(target: LiveVoiceTarget, error: string | undefined) => void>(),
  } satisfies LiveVoicePlatform<string>;
  const registry = createLiveVoiceRegistry<string>(platform);
  const socket = async (index: number) => {
    await vi.waitFor(() => expect(sockets.length).toBe(index + 1));
    sockets[index]!.open();
    return sockets[index]!;
  };
  return {
    registry,
    platform,
    streaming,
    stopMeter,
    devices,
    sockets,
    peers,
    socket,
    view: (target: LiveVoiceTarget) =>
      registry.getSnapshot().get(liveVoiceKey(target.environmentId, target.threadId)),
    setCatalog: (status: Parameters<typeof catalog>[0]) => setCatalog(catalog(status)),
    /** The feed shows the Codex call here. */
    showCodexCall: ({ threadId }: LiveVoiceTarget) =>
      setState(
        reduceLiveVoiceEvent(EMPTY_LIVE_VOICE_SERVER_STATE, {
          type: "snapshot",
          calls: [{ threadId, callId: "codex-call", status: "active", handoffs: [] }],
        }),
      ),
    setLink: (connected: boolean) => setLink(connected),
    setOnline: (online: boolean) => {
      isOnline = online;
    },
    /** Loses the connection until the call has given up. */
    async drop(socket: ReturnType<typeof fakeSocket>) {
      isOnline = false;
      socket.disconnect();
      await vi.advanceTimersByTimeAsync(35_000);
      isOnline = true;
    },
    /** Presses Call, allows the microphone and has the server take the call. */
    async connect(from: Parameters<typeof registry.start>[0] = request) {
      const index = sockets.length;
      const starting = registry.start(from);
      devices.at(-1)!.allow();
      const opened = await socket(index);
      opened.event({ type: "ready", callId: `call-${index + 1}`, reconnects: true });
      await starting;
      return { socket: opened, devices: devices.at(-1)! };
    },
    [Symbol.dispose]: () => vi.useRealTimers(),
  };
}
interface Setup {
  readonly client: "web" | "mobile";
  readonly chosen: (environmentId: EnvironmentId) => boolean;
}

/** What this client knows of its environments. */
function catalog(status: "on" | "off" | "removed"): EnvironmentCatalogState {
  const entry = {
    target: new BearerConnectionTarget({ environmentId, connectionId: "connection", label: "T3" }),
    profile: Option.none(),
    enabled: status === "on",
  };
  return { isReady: true, entries: new Map(status === "removed" ? [] : [[environmentId, entry]]) };
}

/** Nothing of the call still listens, plays or is connected. */
function expectReleased(
  { stopMeter }: ReturnType<typeof setup>,
  devices: ReturnType<typeof fakeDevices>,
  socket: ReturnType<typeof fakeSocket>,
) {
  expect(devices.track.stop).toHaveBeenCalled();
  expect(devices.open.close).toHaveBeenCalled();
  for (const { audio } of devices.audios) expect(audio.close).toHaveBeenCalled();
  expect(socket.close).toHaveBeenCalled();
  expect(stopMeter).toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
}

describe("the engine of a call", () => {
  it.each([
    { setting: "streaming", capability: true, web: "streaming" },
    { setting: "streaming", capability: false, web: "codex_live" },
    { setting: "streaming", capability: undefined, web: "codex_live" },
    { setting: "codex_live", capability: true, web: "codex_live" },
    { setting: "codex_live", capability: undefined, web: "codex_live" },
  ] as const)(
    "$setting with the capability $capability is $web on web and codex_live on mobile",
    async ({ setting, capability, web }) => {
      const chosen = () =>
        chosenLiveVoiceEngine(
          { liveVoiceEngine: setting },
          capability === undefined ? {} : { streamingVoice: capability },
        ) === "streaming";
      for (const [client, engine] of [
        ["web", web],
        ["mobile", "codex_live"],
      ] as const) {
        using call = setup({ client, chosen });
        if (engine === "streaming") await call.connect();
        else await call.registry.start(request);
        expect(call.streaming.openDevices).toHaveBeenCalledTimes(engine === "streaming" ? 1 : 0);
        expect(call.peers.length).toBe(engine === "streaming" ? 0 : 1);
        expect(call.view(request)).toMatchObject({ state: "active", reconnecting: false });
      }
    },
  );
});

describe("what a streaming call is doing", () => {
  async function talking() {
    const call = setup();
    const { registry } = call;
    const { socket, devices } = await call.connect();
    const [{ audio, events }] = devices.audios as [(typeof devices.audios)[number]];
    return {
      audio,
      call,
      registry,
      socket,
      events,
      activity: (...atWork: string[]) =>
        registry.getActivity(
          request,
          atWork.map((id) => MessageId.make(id)),
        ),
      ask: (text: string, row: string) => {
        socket.event({ type: "transcript-partial", text });
        socket.event({ type: "transcript-final", text, messageId: MessageId.make(row) });
      },
      reply: (replyId: string, text = "All of them pass.", ms = 1_000) => {
        socket.event({ type: "reply-started", replyId });
        socket.event({ type: "reply-text", replyId, delta: text });
        socket.binary(ms * 48);
      },
      [Symbol.dispose]: () => call[Symbol.dispose](),
    };
  }

  it("follows a turn with an interruption", async () => {
    using talk = await talking();
    const { ask, events, registry, reply, socket } = talk;
    const captions = createLiveVoiceCaptions(registry, request);
    using _captions = { [Symbol.dispose]: captions.subscribe(() => undefined) };
    const seen: string[] = [];
    const follow = () => {
      const activity = registry.getActivity(request);
      if (seen.at(-1) !== activity) seen.push(activity);
    };
    registry.subscribe(follow);
    follow();
    // Nobody can say whether an "okay" gets an answer.
    socket.event({ type: "transcript-final", text: "Okay." });
    expect(seen).toEqual(["listening"]);
    ask("Run the tests", "request-1");
    reply("reply-1");
    events.onSounding("reply-1");
    expect(seen).toEqual(["listening", "thinking", "speaking"]);
    expect(captions.getSnapshot().reply).not.toBe("");

    events.onSpeech("started");
    expect(seen).toEqual(["listening", "thinking", "speaking", "listening"]);
    expect(captions.getSnapshot()).toEqual({ user: "", reply: "" });
    ask("And the linter", "request-2");
    expect(seen.at(-1)).toBe("listening");
    socket.event({ type: "reply-interrupted", replyId: "reply-1" });
    events.onSpeech("stopped");
    reply("reply-2");
    events.onSounding("reply-2");
    socket.event({ type: "reply-audio-finished", replyId: "reply-2" });
    events.onReplyPlayed("reply-2");
    expect(seen.slice(4)).toEqual(["thinking", "speaking", "listening"]);
    // A turn that failed is not worked on anymore.
    ask("Try again", "request-3");
    socket.event({ type: "error", message: "The turn failed." });
    expect(seen.slice(7)).toEqual(["thinking", "listening"]);
  });

  it("keeps a question with its answer, however long that takes", async () => {
    using talk = await talking();
    const { audio, events, registry, reply, socket } = talk;
    const captions = createLiveVoiceCaptions(registry, request);
    using _captions = { [Symbol.dispose]: captions.subscribe(() => undefined) };
    const exchange = keepLiveVoiceExchange(registry, request);
    using _exchange = { [Symbol.dispose]: exchange.stop };
    const wait = () => vi.advanceTimersByTimeAsync(10_000);
    const play = (replyId: string) => {
      events.onSounding(replyId);
      socket.event({ type: "reply-audio-finished", replyId });
      audio.drop([replyId]);
      events.onReplyPlayed(replyId);
      events.onSounding(null);
    };
    talk.ask("Run the tests", "request-1");
    await wait();
    reply("reply-1");
    events.onSounding("reply-1");
    expect(exchange.getSnapshot().user).toBe("Run the tests");
    registry.setHeld(request, true);
    events.onSounding(null);
    await wait();
    registry.setHeld(request, false);
    play("reply-1");
    await wait();
    expect(exchange.getSnapshot().user).toBe("Run the tests");
    // What the call says of itself later answers nothing.
    reply("reply-2", "The linter is done too.");
    play("reply-2");
    await wait();
    expect(exchange.getSnapshot()).toEqual({ user: "", reply: expect.stringMatching(/^The/) });

    talk.ask("Okay, keep going.", "request-2");
    reply("step-1", "Here is the first file.");
    play("step-1");
    expect(captions.getSnapshot().user).toBe("Okay, keep going.");
    expect(exchange.getSnapshot().user).toBe("Okay, keep going.");
    // Both steps begin with the same words, within the time the captions linger.
    reply("step-2", "Here is the second file.");
    play("step-2");
    expect(captions.getSnapshot().user).toBe("");
    expect(exchange.getSnapshot().user).toBe("");
  });

  it("keeps a muted reply until the user speaks, unmutes or takes the call elsewhere", async () => {
    using talk = await talking();
    const { call, events, registry, reply, socket } = talk;
    const mute = (isMuted: boolean) => {
      call.streaming.areRepliesMuted.mockReturnValue(isMuted);
      registry.syncRepliesMuted();
    };
    const captions = createLiveVoiceCaptions(registry, request);
    using _captions = { [Symbol.dispose]: captions.subscribe(() => undefined) };
    const exchange = keepLiveVoiceExchange(registry, request);
    using _exchange = { [Symbol.dispose]: exchange.stop };
    const shown = async (ms = 60_000) => {
      await vi.advanceTimersByTimeAsync(ms);
      return captions.getSnapshot();
    };
    const play = (replyId: string, late = "") => {
      reply(replyId);
      events.onSounding(replyId);
      // These words come after the captions last looked.
      if (late !== "") socket.event({ type: "reply-text", replyId, delta: late });
      socket.event({ type: "reply-audio-finished", replyId });
      events.onReplyPlayed(replyId);
      events.onSounding(null);
    };
    const nothing = { user: "", reply: "" };
    mute(true);
    talk.ask("Run the tests", "request-1");
    play("reply-1", " Done.");
    expect(await shown()).toEqual({ user: "Run the tests", reply: "All of them pass. Done." });
    socket.event({ type: "transcript-partial", text: "And" });
    expect(await shown(0)).toEqual({ user: "And", reply: "" });
    talk.ask("And the linter", "request-2");
    play("reply-2");
    expect((await shown()).reply).toBe("All of them pass.");
    mute(false);
    expect(await shown(4_000)).toEqual(nothing);
    // The view of the call keeps it, for the user who comes back to it.
    expect(exchange.getSnapshot()).toEqual({ user: "And the linter", reply: "All of them pass." });
    mute(true);
    expect(await shown()).toEqual(nothing);

    mute(false);
    play("spoken");
    expect(await shown(4_000)).toEqual(nothing);
    mute(true);
    expect(await shown()).toEqual(nothing);
    play("reply-3");
    expect((await shown()).reply).toBe("All of them pass.");
    // The next step of a presentation is cancelled before anyone could see it.
    reply("step");
    socket.event({ type: "reply-interrupted", replyId: "step" });
    expect(await shown()).toEqual(nothing);
    play("reply-4");
    expect((await shown()).reply).toBe("All of them pass.");
    socket.event({ type: "switched", threadId: ThreadId.make("markets") });
    expect(registry.getLatestWords(on("markets")).read).toBe("");
    expect(await shown(4_000)).toEqual(nothing);
    socket.event({ type: "switched", threadId: request.threadId });
    expect(await shown()).toEqual(nothing);
  });

  it("does not speak through a silence in the middle of a reply", async () => {
    using talk = await talking();
    talk.ask("Run the tests", "request-1");
    talk.reply("reply-1");
    talk.events.onSounding("reply-1");
    // A pause between two sentences is none.
    talk.events.onSounding(null);
    await vi.advanceTimersByTimeAsync(300);
    talk.events.onSounding("reply-1");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(talk.activity()).toBe("speaking");
    talk.events.onSounding(null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(talk.activity()).toBe("listening");
    talk.events.onSounding("reply-1");
    expect(talk.activity()).toBe("speaking");
  });

  it("does not take a reply for heard that follows another one and is still silent", async () => {
    using talk = await talking();
    const { activity, events, reply, socket } = talk;
    talk.ask("Run the tests", "request-1");
    reply("reply-1", "Let me look.");
    events.onSounding("reply-1");
    socket.event({ type: "reply-audio-finished", replyId: "reply-1" });
    events.onSounding(null);
    events.onReplyPlayed("reply-1");
    expect(activity("request-1")).toBe("thinking");
    reply("reply-2");
    expect(activity("request-1")).toBe("thinking");
    events.onSounding("reply-2");
    expect(activity("request-1")).toBe("speaking");
  });

  it("does not show a reply that the user cuts off at once", async () => {
    using talk = await talking();
    const { events } = talk;
    const shown: string[] = [];
    const followed = followLiveVoiceActivity(talk.registry, request);
    using _followed = {
      [Symbol.dispose]: followed.subscribe(() => shown.push(followed.getSnapshot())),
    };
    talk.ask("Run the tests", "request-1");
    talk.reply("reply-1");
    events.onSounding("reply-1");
    await vi.advanceTimersByTimeAsync(150);
    events.onSpeech("started");
    await vi.advanceTimersByTimeAsync(500);
    expect(shown).toEqual(["thinking", "listening"]);
    events.onSpeech("stopped");
    await vi.advanceTimersByTimeAsync(600);
    events.onSounding("reply-1");
    await vi.advanceTimersByTimeAsync(300);
    expect(shown).toEqual(["thinking", "listening", "speaking"]);
  });

  it("tells since when the agent works on what it was asked", async () => {
    const { call, registry, ask } = await talking();
    using _call = call;
    const since = (...atWork: string[]) =>
      registry.getWorkingSince(
        request,
        atWork.map((id) => MessageId.make(id)),
      );
    expect(since("typed")).toBeUndefined();
    vi.setSystemTime(50_000);
    ask("Run the tests", "tests");
    expect(since()).toBe(50_000);
    vi.setSystemTime(70_000);
    ask("And the build", "build");
    expect(since("tests", "build")).toBe(50_000);
    expect(since("build", "typed")).toBe(70_000);
  });

  it("thinks while the thread works on its request, and not on other work", async () => {
    using talk = await talking();
    const { activity, ask, events, reply, socket } = talk;
    ask("Run the tests", "request-1");
    reply("reply-1", "Let me look.");
    events.onSounding("reply-1");
    socket.event({ type: "reply-audio-finished", replyId: "reply-1" });
    events.onReplyPlayed("reply-1");
    events.onSounding(null);
    expect(activity("typed", "request-1")).toBe("thinking");
    expect(activity("typed")).toBe("listening");
    socket.event({ type: "transcript-partial", text: "By the way" });
    expect(activity("request-1")).toBe("listening");
    socket.event({ type: "transcript-final", text: "Okay." });
    expect(activity("request-1")).toBe("thinking");
    // The server can answer one itself, and then no run ever has it.
    ask("Zoom in", "request-2");
    expect(activity()).toBe("thinking");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(activity()).toBe("listening");
  });

  it("knows what a run answers now, unless it waits for the user", () => {
    const steer = (messageId: string, ordinal: number, status = "completed") => ({
      type: "user_message",
      runId: "run",
      inputIntent: "steer",
      messageId,
      ordinal,
      status,
    });
    const thread = (
      status: string,
      { requestStatus = "resolved", steers = [] as ReturnType<typeof steer>[] } = {},
    ) =>
      ({
        runs: [
          { id: "old", status: "completed", userMessageId: "done" },
          { id: "run", status, userMessageId: "started" },
        ],
        runtimeRequests: [{ status: requestStatus, kind: "command" }],
        turnItems: [
          { ...steer("done", 1), runId: "old" },
          { ...steer("started", 2), inputIntent: "turn_start" },
          ...steers,
        ],
      }) as unknown as Parameters<typeof messagesAtWork>[0];
    const steered = (...steers: ReturnType<typeof steer>[]) =>
      messagesAtWork(thread("running", { steers }));
    expect(steered()).toEqual(["started"]);
    // The agent has not read it yet, and goes on with what it had.
    expect(steered(steer("typed", 3, "pending"))).toEqual(["started"]);
    expect(steered(steer("typed", 3))).toEqual(["typed"]);
    expect(steered(steer("spoken", 5), steer("typed", 3))).toEqual(["spoken"]);
    expect(steered(steer("typed", 3), steer("refused", 4, "cancelled"))).toEqual(["typed"]);
    for (const status of ["completed", "failed", "interrupted", "cancelled", "waiting"])
      expect(messagesAtWork(thread(status))).toEqual([]);
    expect(messagesAtWork(thread("running", { requestStatus: "pending" }))).toEqual([]);
  });

  it.each([
    ["キーを確認してから、保存された領収書を返します。見つからない場合はカードに請求します。", 10],
    ["The charge function looks up the key first, and returns the saved receipt.", 12],
  ])("gives only the words of a reply that are being heard: %s", async (text, most) => {
    using talk = await talking();
    talk.reply("reply-1", text, 8_000);
    const { reply } = talk.registry.getLatestWords(request);
    expect(reply).not.toBe("");
    expect(text.startsWith(reply)).toBe(true);
    expect(reply.length).toBeLessThanOrEqual(most);
  });
});

describe("starting a streaming call", () => {
  it("opens the speaker in the click and connects only once the microphone is allowed", async () => {
    using call = setup();
    const { registry, streaming, platform, devices, socket, view } = call;
    const launched = Promise.withResolvers<void>();
    const starting = registry.start({ ...request, ensureThread: () => launched.promise });
    // Browsers let nothing start audio after the first await.
    expect(streaming.openDevices).toHaveBeenCalledOnce();
    expect(view(request)?.state).toBe("starting");
    // The composer can change while the browser asks.
    registry.configure(request, config("approval-required"));
    await vi.advanceTimersByTimeAsync(60_000);
    devices[0]!.open.speechLanguage = "de";
    devices[0]!.allow();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(streaming.getUrl).not.toHaveBeenCalled();
    launched.resolve();

    const opened = await socket(0);
    expect(opened.sent()).toEqual([
      {
        type: "start",
        repliesMuted: false,
        threadId: request.threadId,
        attemptId: expect.any(String),
        speechLanguage: "de",
        runConfig: config("approval-required"),
      },
    ]);
    expect(devices[0]!.open.onConnected).not.toHaveBeenCalled();
    opened.event({ type: "ready", callId: "call-1" });
    await starting;
    expect(view(request)).toEqual({
      id: expect.any(String),
      state: "active",
      providerInstanceId: null,
      reconnecting: false,
      microphoneMuted: false,
      takesText: false,
    });
    expect(platform.startMeter).toHaveBeenCalledOnce();
    const [[isAudible]] = devices[0]!.open.onConnected.mock.calls as [[() => boolean]];
    expect(isAudible()).toBe(true);
    registry.setHeld(request, true);
    expect(isAudible()).toBe(false);

    // The engine takes no typed text, so nothing may seem to have arrived.
    registry.setHeld(request, false);
    await expect(registry.sendText(request, "Use port 4000")).rejects.toThrow();
    expect(platform.sendText).not.toHaveBeenCalled();
  });

  it("releases the speaker and tells why when the microphone is refused", async () => {
    using call = setup();
    const { registry, streaming, devices } = call;
    const starting = registry.start(request);
    const refused = new Error("Permission denied");
    devices[0]!.refuse(refused);
    await expect(starting).rejects.toBe(refused);
    expect(devices[0]!.open.close).toHaveBeenCalledOnce();
    expect(streaming.getUrl).not.toHaveBeenCalled();
    expect(registry.getSnapshot().size).toBe(0);
  });

  it("releases everything when the user hangs up while the browser still asks", async () => {
    using call = setup();
    const { registry, platform, streaming, devices } = call;
    const starting = registry.start(request);
    await registry.stop(request);
    // The prompt can stay open for as long as the user likes.
    expect(devices[0]!.open.close).toHaveBeenCalledOnce();
    expect(registry.getSnapshot().size).toBe(0);
    devices[0]!.allow();
    await expect(starting).resolves.toBeUndefined();
    expect(devices[0]!.track.stop).toHaveBeenCalledOnce();
    expect(streaming.getUrl).not.toHaveBeenCalled();
    expect(platform.reportDropped).not.toHaveBeenCalled();
    expect(streaming.reportFailed).not.toHaveBeenCalled();
  });
});

describe("the settings a streaming call starts with", () => {
  it.each(["a new call", "a rejoin"])("are those of the moment %s starts", async (what) => {
    using call = setup();
    const { registry, streaming, devices } = call;
    if (what === "a rejoin") await call.drop((await call.connect()).socket);
    const index = call.sockets.length;
    const ticket = Promise.withResolvers<string>();
    streaming.getUrl.mockClear().mockReturnValueOnce(ticket.promise);
    const starting = registry.start(request);
    devices.at(-1)!.allow();
    await vi.waitFor(() => expect(streaming.getUrl).toHaveBeenCalledOnce());
    registry.configure(request, config("auto-accept-edits"));
    ticket.resolve("wss://example.test/ws/live-voice?wsTicket=ticket");
    await vi.waitFor(() => expect(call.sockets.length).toBe(index + 1));
    const socket = call.sockets[index]!;
    // The ticket is there, and the socket still opens.
    registry.configure(request, config("approval-required"));
    socket.open();
    socket.event({ type: "ready", callId: "call" });
    await starting;
    expect(socket.sent()).toMatchObject([
      {
        type: "start",
        runConfig: { runtimeMode: "approval-required" },
        ...(what === "a rejoin" ? { rejoinOf: "call-1" } : {}),
      },
    ]);
  });

  it("are not asked of the server once the user has hung up", async () => {
    using call = setup();
    const { registry, streaming, devices } = call;
    let signal: AbortSignal | undefined;
    streaming.getUrl.mockImplementationOnce((_id, given) => {
      signal = given;
      return new Promise(() => {});
    });
    const starting = registry.start(request);
    devices[0]!.allow();
    await vi.waitFor(() => expect(signal?.aborted).toBe(false));
    await registry.stop(request);
    await starting;
    expect(signal?.aborted).toBe(true);
  });
});

describe("during a streaming call", () => {
  it("turns off both directions on hold, and goes on with the reply it held", async () => {
    using call = setup();
    const { registry, view, stopMeter } = call;
    const first = await call.connect();
    first.socket.event({ type: "reply-started", replyId: "reply" });
    const [{ events }] = first.devices.audios as [(typeof first.devices.audios)[number]];
    registry.setHeld(request, true);
    expect(first.devices.track.enabled).toBe(false);
    expect(first.devices.isPaused()).toBe(true);
    expect(stopMeter).toHaveBeenCalledOnce();
    expect(view(request)?.state).toBe("held");
    events.onMicrophone(new Uint8Array([1, 0]));
    expect(first.socket.sent().at(-1)).toEqual(new Uint8Array(2));

    registry.setHeld(request, false);
    expect(first.devices.track.enabled).toBe(true);
    expect(first.devices.isPaused()).toBe(false);
    events.onMicrophone(new Uint8Array([1, 0]));
    expect(first.socket.sent().at(-1)).toEqual(new Uint8Array([1, 0]));

    // One call has the microphone, whichever engine the others run on.
    const second = await call.connect({ ...request, ...on("second") });
    expect(view(request)?.state).toBe("held");
    expect(first.devices.track.enabled).toBe(false);
    expect(second.devices.track.enabled).toBe(true);
    expect(first.socket.close).not.toHaveBeenCalled();
  });

  it("keeps the microphone muted over a hold, a move and a reconnect, and only that", async () => {
    using call = setup();
    const { registry, stopMeter, platform } = call;
    const { devices, socket } = await call.connect();
    const [{ audio, events }] = devices.audios as [(typeof devices.audios)[number]];
    const sends = (to: typeof socket, pcm: Uint8Array) => {
      events.onMicrophone(new Uint8Array([1, 0]));
      expect(to.sent().at(-1)).toEqual(pcm);
    };
    registry.setMicrophoneMuted(request, true);
    expect(call.view(request)).toMatchObject({ state: "active", microphoneMuted: true });
    expect(devices.track.enabled).toBe(false);
    expect(stopMeter).toHaveBeenCalledOnce();
    sends(socket, new Uint8Array(2));
    // The reply is still to be heard.
    expect(audio.setMuted).toHaveBeenLastCalledWith(false);
    expect(devices.isPaused()).toBe(false);

    registry.setHeld(request, true);
    registry.setHeld(request, false);
    const markets = on("markets");
    socket.event({ type: "switched", threadId: markets.threadId });
    socket.disconnect();
    await vi.advanceTimersByTimeAsync(500);
    const again = await call.socket(1);
    again.event({ type: "ready", callId: "call-2" });
    expect(call.view(markets)).toMatchObject({ state: "active", microphoneMuted: true });
    expect(devices.track.enabled).toBe(false);
    sends(again, new Uint8Array(2));
    expect(platform.startMeter).toHaveBeenCalledOnce();

    expect(audio.setMicrophoneMuted.mock.calls).toEqual([[true]]);

    registry.setMicrophoneMuted(markets, false);
    expect(call.view(markets)?.microphoneMuted).toBe(false);
    // The browser can still hold some of what it heard before.
    expect(devices.track.enabled).toBe(false);
    vi.advanceTimersByTime(100);
    expect(devices.track.enabled).toBe(true);
    expect(audio.setMicrophoneMuted).toHaveBeenLastCalledWith(false);
    expect(platform.startMeter).toHaveBeenCalledTimes(2);
    sends(again, new Uint8Array([1, 0]));
  });

  it("leaves the microphone to the call started last, whichever connects first", async () => {
    using call = setup();
    const { registry, devices, view } = call;
    const [first, second] = [on("first"), on("second")];
    const starting = [first, second].map((target) => registry.start({ ...request, ...target }));
    for (const device of devices) device.allow();
    await vi.waitFor(() => expect(call.sockets.length).toBe(2));
    const [a, b] = [call.sockets[0]!, call.sockets[1]!];
    a.open();
    b.open();
    a.event({ type: "ready", callId: "a" });
    await starting[0];
    expect(view(first)?.state).toBe("held");
    expect(devices.map(({ track }) => track.enabled)).toEqual([false, true]);
    b.event({ type: "ready", callId: "b" });
    await starting[1];
    expect([view(first)?.state, view(second)?.state]).toEqual(["held", "active"]);
    expect(devices.map(({ track }) => track.enabled)).toEqual([false, true]);
  });

  it("follows the call to another thread, with its audio", async () => {
    using call = setup();
    const { registry, view } = call;
    const moves = vi.fn();
    registry.subscribeMoves(moves);
    const { devices, socket } = await call.connect();
    const markets = on("markets");
    socket.event({ type: "switched", threadId: markets.threadId });
    expect(moves.mock.calls).toEqual([[{ ...markets, show: true }]]);
    expect(view(request)).toBeUndefined();
    expect(view(markets)?.state).toBe("active");
    expect(registry.serverCall(markets)?.callId).toBe("call-1");
    expect(devices.track.stop).not.toHaveBeenCalled();
    expect(devices.audios[0]!.audio.close).not.toHaveBeenCalled();

    // The composer that opens with the thread picks for that one, and the call is held from there.
    registry.configure(markets, config("approval-required"));
    expect(socket.sent().at(-1)).toMatchObject({ type: "configure", threadId: markets.threadId });
    registry.setHeld(request, true);
    expect(devices.track.enabled).toBe(true);
    registry.setHeld(markets, true);
    expect(devices.track.enabled).toBe(false);
    socket.event({ type: "switched", threadId: request.threadId });
    expect(moves).toHaveBeenLastCalledWith({ ...on("thread"), show: false });
    expect(view(request)?.state).toBe("held");

    await registry.stop(markets);
    expect(view(request)?.state).toBe("held");
    const stopping = registry.stop(request);
    expect(socket.sent().at(-1)).toEqual({ type: "stop" });
    socket.event({ type: "closed" });
    await stopping;
    expectReleased(call, devices, socket);
    expect(registry.getSnapshot().size).toBe(0);
  });

  it("sends changed settings at once, each to the thread they were picked on", async () => {
    using call = setup();
    const { registry, platform, devices } = call;
    const settings = (socket: ReturnType<typeof fakeSocket>) =>
      socket
        .sent()
        .flatMap(({ type, threadId, runConfig }) =>
          type === "configure" ? [[threadId, runConfig.runtimeMode]] : [],
        );
    const starting = registry.start(request);
    devices[0]!.allow();
    const socket = await call.socket(0);
    // The call has begun with the settings from before.
    registry.configure(request, config("approval-required"));
    expect(settings(socket)).toEqual([]);
    socket.event({ type: "ready", callId: "call-1" });
    await starting;
    expect(settings(socket)).toEqual([["thread", "approval-required"]]);
    registry.configure(request, config("approval-required"));
    expect(settings(socket).length).toBe(1);

    // The call has its own connection, so stricter permissions do not wait for T3's to be back.
    call.setLink(false);
    registry.setHeld(request, true);
    registry.configure(request, config("full-access"));
    registry.configure(request, config("approval-required"));
    expect(settings(socket).slice(1)).toEqual([
      ["thread", "full-access"],
      ["thread", "approval-required"],
    ]);
    call.setLink(true);
    expect(settings(socket).length).toBe(3);

    const markets = on("markets");
    socket.event({ type: "switched", threadId: markets.threadId });
    // The composer of the thread it left can still be on screen.
    registry.configure(request, config("full-access"));
    registry.setHeld(markets, false);
    expect(settings(socket).length).toBe(3);
    // The server has no settings of this thread's composer yet, so even the same ones are news.
    registry.configure(markets, config("approval-required"));
    expect(settings(socket).slice(3)).toEqual([["markets", "approval-required"]]);
    expect(platform.configure).not.toHaveBeenCalled();
  });

  it("mutes at once wherever the call is, without a word of its settings", async () => {
    using call = setup();
    const { registry, streaming, devices } = call;
    const mute = (isMuted: boolean) => {
      streaming.areRepliesMuted.mockReturnValue(isMuted);
      registry.syncRepliesMuted();
      expect(devices.at(-1)!.audios[0]!.audio.setMuted).toHaveBeenLastCalledWith(isMuted);
    };
    const commands = (socket: ReturnType<typeof fakeSocket>) =>
      socket.sent().map(({ type, repliesMuted, muted }) => [type, repliesMuted ?? muted]);
    const starting = registry.start(request);
    devices[0]!.allow();
    const socket = await call.socket(0);
    // Too late for the start of the call.
    mute(true);
    expect(commands(socket)).toEqual([["start", false]]);
    socket.event({ type: "ready", callId: "call-1", mutesReplies: true });
    await starting;
    // Nobody has opened this thread's composer, so there are no settings of it.
    const markets = on("markets");
    socket.event({ type: "switched", threadId: markets.threadId });
    mute(false);
    mute(true);
    expect(commands(socket).slice(1)).toEqual([
      ["mute-replies", true],
      ["mute-replies", false],
      ["mute-replies", true],
    ]);
    await call.drop(socket);

    // It stays muted in the next call. A server that does not know the command would end that one.
    const old = await call.connect({ ...request, ...markets });
    mute(false);
    expect(commands(old.socket)).toEqual([["start", true]]);
  });

  it("applies a model pick to the composer named by the frame after a move", async () => {
    using call = setup();
    const { socket } = await call.connect();
    const markets = on("markets");
    const release = vi.fn();
    const lateRelease = vi.fn();
    call.platform.selectModel.mockReturnValueOnce(release).mockReturnValueOnce(lateRelease);
    const { modelSelection: selection } = config("approval-required");
    socket.event({
      type: "model-pick",
      threadId: request.threadId,
      pick: { commandId: CommandId.make("voice-pick-before-departure"), selection },
    });
    expect(release).not.toHaveBeenCalled();
    socket.event({ type: "switched", threadId: markets.threadId });
    expect(call.view(markets)?.state).toBe("active");
    expect(release).toHaveBeenCalledOnce();
    socket.event({
      type: "model-pick",
      threadId: request.threadId,
      pick: { commandId: CommandId.make("voice-pick-on-original-thread"), selection },
    });
    expect(call.platform.selectModel.mock.calls).toEqual([
      [on("thread"), selection],
      [on("thread"), selection],
    ]);
    expect(lateRelease).toHaveBeenCalledOnce();
  });

  it("takes over what an open composer shows, along with the call it replaces there", async () => {
    using call = setup();
    const { registry } = call;
    const markets = on("markets");
    const settings = (socket: ReturnType<typeof fakeSocket>) =>
      socket
        .sent()
        .slice(1)
        .map(({ threadId, runConfig }) => [threadId, runConfig?.runtimeMode]);
    await call.connect({ ...request, ...markets });
    // The composer has no reason to send them again, as a call stays on its thread throughout.
    const leave = registry.configure(markets, config("approval-required"));
    const second = await call.connect();
    second.socket.event({ type: "switched", threadId: markets.threadId });
    expect(call.view(markets)?.state).toBe("active");
    expect(settings(second.socket)).toEqual([["markets", "approval-required"]]);

    // Without a composer there, the thread's own settings can be stricter by now.
    leave();
    const third = await call.connect();
    third.socket.event({ type: "switched", threadId: markets.threadId });
    expect(settings(third.socket)).toEqual([]);
  });

  it("gets the mode that the composer shows, while Codex Live gets the one that was picked", async () => {
    let streams = false;
    using call = setup({ chosen: () => streams });
    const { registry, platform } = call;
    await registry.start({ ...request, handoffConfig: config("auto") });
    registry.configure(request, config("full-access"), config("approval-required"));
    expect(platform.configure).toHaveBeenCalledExactlyOnceWith(on("thread"), config("full-access"));
    streams = true;
    const { socket } = await call.connect({ ...request, ...on("second") });
    call.peers[0]!.onFailed();
    socket.event({ type: "switched", threadId: request.threadId });
    expect(socket.sent().at(-1)).toMatchObject({
      type: "configure",
      runConfig: { runtimeMode: "approval-required" },
    });
    registry.configure(request, config("full-access"), config("auto"));
    expect(socket.sent().at(-1)).toMatchObject({ runConfig: { runtimeMode: "auto" } });

    const stopping = registry.stop(request);
    socket.event({ type: "closed" });
    await stopping;
    platform.configure.mockClear();
    streams = false;
    await registry.start({ ...request, ...on("third") });
    call.showCodexCall(request);
    expect(call.view(request)?.takesText).toBeUndefined();
    expect(platform.configure).toHaveBeenCalledExactlyOnceWith(on("thread"), config("full-access"));
  });

  it("keeps settings picked while it connected from the thread it was moved to", async () => {
    using call = setup();
    const { registry, devices } = call;
    const starting = registry.start(request);
    devices[0]!.allow();
    const socket = await call.socket(0);
    registry.configure(request, config("approval-required"));
    socket.event({ type: "ready", callId: "call-1" });
    socket.event({ type: "switched", threadId: on("markets").threadId });
    await starting;
    expect(call.view(on("markets"))?.state).toBe("active");
    expect(socket.sent().map(({ type }) => type)).toEqual(["start"]);
  });

  it("takes the place of a call whose own socket has not told of its end yet", async () => {
    using call = setup();
    const replaced = await call.connect();
    const second = on("second");
    const { devices, socket } = await call.connect({ ...request, ...second });
    socket.event({ type: "switched", threadId: request.threadId });
    expect(call.view(second)).toBeUndefined();
    expect(call.registry.serverCall(request)?.callId).toBe("call-2");
    expect(devices.track.stop).not.toHaveBeenCalled();
    expect(replaced.devices.track.stop).toHaveBeenCalledOnce();
    replaced.socket.event({ type: "closed" });
    expect(replaced.socket.close).toHaveBeenCalledOnce();
    expect(call.view(request)?.state).toBe("active");
  });

  it("tells of a failed request once, and goes on", async () => {
    using call = setup();
    const { registry, streaming, platform, view } = call;
    const { socket } = await call.connect();
    socket.event({ type: "transcript-final", text: "Run the tests" });
    socket.event({ type: "error", message: "Rate limit reached" });
    socket.event({ type: "transcript-partial", text: " " });
    expect(streaming.reportTurnError.mock.calls).toEqual([[on("thread"), "Rate limit reached"]]);
    expect(view(request)?.state).toBe("active");
    expect(registry.serverCall(request)?.phrases).toMatchObject([{ text: "Run the tests" }]);
    expect(streaming.reportFailed).not.toHaveBeenCalled();
    expect(platform.reportDropped).not.toHaveBeenCalled();
  });

  /** What the thread shows of a call beside these rows. */
  const shown = (
    { registry }: ReturnType<typeof setup>,
    target: LiveVoiceTarget,
    ...rows: LiveVoiceRow["item"][]
  ) =>
    (registry.serverCall(target)?.unsaved?.(rows.map((item) => ({ item }))) ?? []).map(
      ({ role, text }) => `${role}: ${text}`,
    );
  const asked = (text: string) => ({ type: "user_message", text, messageId: `asked ${text}` });
  const answered = (text: string) => ({
    type: "assistant_message",
    text,
    messageId: `answered ${text}`,
  });
  /** A whole reply, which the user can hear later than it arrives. */
  const say = (
    socket: ReturnType<typeof fakeSocket>,
    replyId: string,
    delta: string,
    messageId?: string,
  ) => {
    socket.event({ type: "reply-started", replyId });
    socket.event({
      type: "reply-text",
      replyId,
      delta,
      ...(messageId === undefined ? {} : { messageId: MessageId.make(messageId) }),
    });
    socket.event({ type: "reply-audio-finished", replyId });
  };

  it("shows what is said, in order, for as long as its named rows take", async () => {
    using call = setup();
    const { devices, socket } = await call.connect();
    // Reading a long thread's words takes time, and the ids already tell.
    const unread = (type: string, messageId: string) => ({
      type,
      messageId,
      get text(): string {
        throw new Error("Its words are not needed.");
      },
    });
    const question = unread("user_message", "question");
    const answer = unread("assistant_message", "answer");
    socket.event({ type: "transcript-partial", text: "Ye" });
    // Words in progress are not saved, so no row can be theirs.
    expect(shown(call, request, asked("Ye"))).toEqual(["user: Ye"]);
    socket.event({
      type: "transcript-final",
      text: "Yes.",
      messageId: MessageId.make(question.messageId),
    });
    say(socket, "one", "Twelve tests.", answer.messageId);
    devices.audios[0]!.events.onReplyPlayed("one");
    const all = ["user: Yes.", "assistant: Twelve tests.", "user: And"];
    // Recognition can take words back, which is no end of an utterance.
    socket.event({ type: "transcript-partial", text: "Uh" });
    socket.event({ type: "transcript-partial", text: "" });
    expect(shown(call, request)).toEqual(all.slice(0, 2));
    // The rows can load late, and what comes next does not replace what waits for them.
    socket.event({ type: "transcript-partial", text: "And" });
    expect(shown(call, request)).toEqual(all);
    // The same word, said before, is another row.
    expect(shown(call, request, unread("user_message", "earlier"))).toEqual(all);
    expect(shown(call, request, question)).toEqual(all.slice(1));
    expect(shown(call, request, question, answer)).toEqual(["user: And"]);
    // An error takes away only what the user was saying.
    socket.event({ type: "error", message: "Speech recognition failed" });
    expect(shown(call, request, question, answer)).toEqual([]);
  });

  it("goes by the words of what the server does not name, and keeps to a match", async () => {
    using call = setup();
    const { devices, socket } = await call.connect();
    socket.event({ type: "transcript-final", text: "Run the tests." });
    expect(shown(call, request, asked("Run the linter"))).toEqual(["user: Run the tests."]);
    const rows = [asked("Run the tests.")];
    expect(shown(call, request, ...rows)).toEqual([]);

    const passed = "All of the tests in app.ts pass.";
    socket.event({ type: "reply-started", replyId: "one" });
    socket.event({ type: "reply-text", replyId: "one", delta: "All" });
    const other = answered("All of it is typed.");
    // So few letters say little, and must not decide for the rest of the reply.
    expect(shown(call, request, ...rows, other)).toEqual([]);
    socket.event({ type: "reply-text", replyId: "one", delta: passed.slice(3) });
    // The same answer to an earlier request is another row.
    expect(shown(call, request, answered(passed), ...rows, other)).toEqual([
      `assistant: ${passed}`,
    ]);
    const markdown = answered("All of the tests in [`app.ts`](/src/app.ts) pass.\n\n- 12 of 12");
    expect(shown(call, request, ...rows, markdown)).toEqual([]);
    expect(shown(call, request, ...rows, markdown, asked("Typed meanwhile"))).toEqual([]);

    // An "okay" over a reply is saved nowhere, and must not stay at the end of the thread.
    socket.event({ type: "transcript-final", text: "Okay." });
    expect(shown(call, request)).toEqual([]);
    // Neither must a spoken notice, once the thread has gone on.
    socket.event({ type: "reply-audio-finished", replyId: "one" });
    devices.audios[0]!.events.onReplyPlayed("one");
    say(socket, "two", "Sorry, please say it again.");
    devices.audios[0]!.events.onReplyPlayed("two");
    socket.event({ type: "transcript-final", text: "And the linter?" });
    expect(shown(call, request, ...rows, markdown)).toEqual([
      "assistant: Sorry, please say it again.",
      "user: And the linter?",
    ]);
    expect(shown(call, request, ...rows, markdown, asked("And the linter?"))).toEqual([]);
  });

  it("keeps a short reply hidden once its row was there, unless it goes on differently", async () => {
    using call = setup();
    const { devices, socket } = await call.connect();
    const typed = asked("Typed meanwhile");
    const speak = (replyId: string, delta: string) => {
      socket.event({ type: "reply-started", replyId });
      socket.event({ type: "reply-text", replyId, delta });
    };
    const finish = (replyId: string) => {
      socket.event({ type: "reply-audio-finished", replyId });
      devices.audios[0]!.events.onReplyPlayed(replyId);
    };
    const green = answered("The build is **green**.");
    speak("one", "The build is green.");
    expect(shown(call, request, green)).toEqual([]);
    expect(shown(call, request, green, typed)).toEqual([]);
    finish("one");
    expect(shown(call, request, green, typed)).toEqual([]);

    const tests = answered("The tests pass.");
    speak("two", "The");
    expect(shown(call, request, tests)).toEqual([]);
    socket.event({
      type: "reply-text",
      replyId: "two",
      delta: " linter fails in two of the files.",
    });
    expect(shown(call, request, tests, typed)).toEqual([
      "assistant: The linter fails in two of the files.",
    ]);
    const linter = answered("The linter fails in two of the files. Shall I fix them?");
    expect(shown(call, request, tests, linter)).toEqual([]);
    // Once it is settled, more of the same reply does not bring it back.
    for (const delta of [" Shall I", " fix them?"])
      socket.event({ type: "reply-text", replyId: "two", delta });
    expect(shown(call, request, tests, linter, typed)).toEqual([]);
  });

  it("retires a notice that was still being said when a later request was saved", async () => {
    using call = setup();
    const { devices, socket } = await call.connect();
    say(socket, "notice", "Sorry, please say it again.");
    const messageId = MessageId.make("again");
    socket.event({ type: "transcript-final", text: "Run the tests.", messageId });
    const again = { type: "user_message", text: "Run the tests.", messageId };
    const notice = "assistant: Sorry, please say it again.";
    expect(shown(call, request)).toEqual([notice, "user: Run the tests."]);
    // It is still being said.
    expect(shown(call, request, again)).toEqual([notice]);
    socket.event({ type: "transcript-partial", text: "And" });
    expect(shown(call, request, again)).toEqual([notice, "user: And"]);
    devices.audios[0]!.events.onReplyPlayed("notice");
    expect(shown(call, request, again)).toEqual(["user: And"]);
  });

  it("shows a step of a presentation once, and none that was cut off unheard", async () => {
    using call = setup();
    const { devices, socket } = await call.connect();
    const step = (index: number) => ({
      type: "assistant_message",
      text: `Step ${index}.\n\n*Stopped during step ${index} of 2.*`,
      messageId: liveVoiceMessageId("steps", index),
    });
    say(socket, "one", "Step 1.", step(1).messageId);
    devices.audios[0]!.events.onReplyPlayed("one");
    say(socket, "two", "Step 2.", step(2).messageId);
    expect(shown(call, request)).toEqual(["assistant: Step 1.", "assistant: Step 2."]);
    // The user already talked as it began, and the thread has what they said.
    const messageId = MessageId.make("wait");
    socket.event({ type: "transcript-final", text: "Wait.", messageId });
    socket.event({ type: "reply-interrupted", replyId: "two" });
    const wait = { type: "user_message", text: "Wait.", messageId };
    expect(shown(call, request, step(1))).toEqual(["assistant: Step 2.", "user: Wait."]);
    expect(shown(call, request, step(1), wait)).toEqual([]);
    // What is said again has its row further up.
    say(socket, "three", "Step 1.", step(1).messageId);
    expect(shown(call, request, step(1), wait)).toEqual([]);
  });

  it("keeps only the last few phrases whose rows do not come", async () => {
    using call = setup();
    const { socket } = await call.connect();
    for (let said = 1; said <= 6; said += 1)
      socket.event({
        type: "transcript-final",
        text: `Request ${said}`,
        messageId: MessageId.make(`row-${said}`),
      });
    expect(shown(call, request)).toEqual([3, 4, 5, 6].map((said) => `user: Request ${said}`));
  });

  it("leaves everything said before a move to the thread it was said on", async () => {
    using call = setup();
    const { devices, socket } = await call.connect();
    socket.event({ type: "transcript-final", text: "Switch to markets" });
    say(socket, "one", "Switching.", "row-one");
    say(socket, "two", "One moment.", "row-two");
    socket.event({ type: "transcript-partial", text: "Tha" });
    const markets = on("markets");
    socket.event({ type: "switched", threadId: markets.threadId });
    expect(shown(call, markets)).toEqual([]);
    devices.audios[0]!.events.onReplyPlayed("one");
    expect(shown(call, markets)).toEqual([]);
    devices.audios[0]!.events.onReplyPlayed("two");
    // The words that went on through the move are saved where the call is once they are complete.
    socket.event({ type: "transcript-partial", text: "Tha" });
    expect(shown(call, markets)).toEqual(["user: Tha"]);
    socket.event({ type: "transcript-partial", text: "" });
    expect(shown(call, markets)).toEqual([]);
    say(socket, "three", "This is markets.", "row-three");
    expect(shown(call, markets)).toEqual(["assistant: This is markets."]);
  });
});

describe("a streaming call that loses its connection", () => {
  it.each([1, 10, 29])(
    "goes on by itself after %s seconds, and after a second loss",
    async (seconds) => {
      using call = setup();
      const { registry, platform, streaming, view } = call;
      const { devices, socket } = await call.connect();
      const [{ audio, events }] = devices.audios as [(typeof devices.audios)[number]];
      let last = socket;
      for (const [lost, next] of [
        ["call-1", "call-2"],
        ["call-2", "call-3"],
      ] as const) {
        last.event({ type: "reply-started", replyId: `${lost}:1` });
        last.binary(48_000);
        events.onSounding(`${lost}:1`);
        call.setOnline(false);
        last.disconnect();
        expect(view(request)).toMatchObject({ state: "active", reconnecting: true });
        expect([audio.position(), registry.getActivity(request)]).toEqual([null, "listening"]);
        const { length } = call.sockets;
        await vi.advanceTimersByTimeAsync(seconds * 1_000);
        // Nobody listens, so what is said now is lost.
        events.onMicrophone(new Uint8Array(2));
        expect(call.sockets.length).toBe(length);
        call.setOnline(true);
        await vi.advanceTimersByTimeAsync(4_000);
        expect(call.sockets.length).toBe(length + 1);
        last = call.sockets.at(-1)!;
        last.open();
        expect(last.sent()).toEqual([
          expect.objectContaining({
            type: "start",
            threadId: request.threadId,
            rejoinOf: lost,
          }),
        ]);
        expect(view(request)?.reconnecting).toBe(true);
        last.event({ type: "ready", callId: next, reconnects: true });
        expect(view(request)).toMatchObject({ state: "active", reconnecting: false });
        events.onMicrophone(new Uint8Array([1, 0]));
        expect(last.sent().at(-1)).toEqual(new Uint8Array([1, 0]));
      }
      expect(streaming.openDevices).toHaveBeenCalledOnce();
      expect(devices.open.createAudio).toHaveBeenCalledOnce();
      expect(devices.open.onConnected).toHaveBeenCalledOnce();
      expect(devices.track.stop).not.toHaveBeenCalled();
      expect(audio.close).not.toHaveBeenCalled();
      expect(platform.reportDropped).not.toHaveBeenCalled();
      const stopping = registry.stop(request);
      last.event({ type: "closed" });
      await stopping;
      expectReleased(call, devices, last);
    },
  );

  it.each(["open", "closed"])(
    "sends no settings that nobody picked, with the composer %s",
    async (composer) => {
      using call = setup();
      const { registry } = call;
      const { socket } = await call.connect();
      const close = registry.configure(request, config("full-access"));
      if (composer === "closed") close();
      socket.disconnect();
      await vi.advanceTimersByTimeAsync(500);
      const again = await call.socket(1);
      again.event({ type: "ready", callId: "call-2" });
      // It is rendered again once T3 is back, and shows the same.
      if (composer === "open") registry.configure(request, config("full-access"));
      expect(again.sent()).toEqual([expect.not.objectContaining({ runConfig: expect.anything() })]);
      expect(again.sent()[0]).toMatchObject({ type: "start", rejoinOf: "call-1" });
      // This one is on an older server, which wants settings and would take them for a pick.
      again.disconnect();
      expect(registry.getSnapshot().size).toBe(0);
      expect(call.platform.reportDropped).toHaveBeenCalledOnce();
    },
  );

  it("sends a pick again that a dead connection may have swallowed", async () => {
    using call = setup();
    const { registry } = call;
    const { socket } = await call.connect();
    const picks = (to: typeof socket) =>
      to.sent().flatMap(({ type, runConfig }) => (type === "configure" ? [runConfig] : []));
    const lose = async (from: typeof socket, callId: string) => {
      from.disconnect();
      await vi.advanceTimersByTimeAsync(4_000);
      const next = await call.socket(call.sockets.length - 1);
      next.event({ type: "ready", callId, reconnects: true });
      return next;
    };
    registry.configure(request, config("approval-required"));
    expect(picks(socket)).toEqual([config("approval-required")]);
    await vi.advanceTimersByTimeAsync(12_000);
    const second = await lose(socket, "call-2");
    expect(picks(second)).toEqual([config("approval-required")]);
    // The server has said something since, or has had it for long.
    await vi.advanceTimersByTimeAsync(1_000);
    second.event({ type: "transcript-partial", text: "Hello" });
    const third = await lose(second, "call-3");
    expect(picks(third)).toEqual([]);
    registry.configure(request, config("auto"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(picks(await lose(third, "call-4"))).toEqual([]);
  });

  it("stays held and muted, with the settings that were picked meanwhile", async () => {
    using call = setup();
    const { registry, streaming } = call;
    const { devices, socket } = await call.connect();
    const [{ audio, events }] = devices.audios as [(typeof devices.audios)[number]];
    socket.disconnect();
    registry.setHeld(request, true);
    streaming.areRepliesMuted.mockReturnValue(true);
    registry.syncRepliesMuted();
    registry.configure(request, config("auto"));
    await vi.advanceTimersByTimeAsync(500);
    const again = await call.socket(1);
    registry.configure(request, config("approval-required"));
    again.event({ type: "ready", callId: "call-2" });
    expect(again.sent()).toMatchObject([
      { type: "start", repliesMuted: true },
      { type: "configure", runConfig: config("approval-required") },
    ]);
    events.onMicrophone(new Uint8Array([1, 0]));
    expect(again.sent().at(-1)).toEqual(new Uint8Array(2));
    expect([call.view(request)?.state, devices.isPaused()]).toEqual(["held", true]);
    expect(audio.setMuted).toHaveBeenLastCalledWith(true);
  });

  it.each(["by the user", "with its environment"])(
    "ends at once %s while it is away",
    async (how) => {
      using call = setup();
      const { registry, platform, streaming } = call;
      for (const isAsking of [false, true]) {
        const { devices, socket } = await call.connect();
        const { length } = call.sockets;
        const ticket = Promise.withResolvers<string>();
        if (isAsking) streaming.getUrl.mockReturnValueOnce(ticket.promise);
        socket.disconnect();
        await vi.advanceTimersByTimeAsync(isAsking ? 600 : 100);
        if (how === "by the user") await registry.stop(request);
        else call.setCatalog("off");
        expect(registry.getSnapshot().size).toBe(0);
        expectReleased(call, devices, socket);
        ticket.resolve("wss://example.test/late");
        await vi.advanceTimersByTimeAsync(60_000);
        expect(call.sockets.length).toBe(length);
        call.setCatalog("on");
      }
      expect(platform.reportDropped).not.toHaveBeenCalled();
      expect((await call.connect()).socket.sent()[0]).not.toHaveProperty("rejoinOf");
    },
  );

  it.each([
    {
      refusal: "the server says why",
      refuse: { type: "closed", error: "Your phone has it.", reason: "on-another-device" },
      told: "Your phone has it.",
    },
    {
      refusal: "the server only says that another device has it",
      refuse: { type: "closed", reason: "on-another-device" },
      told: "This thread is on a call on another device. End that one first.",
    },
    {
      refusal: "the device may not call anymore",
      refuse: undefined,
      told: "T3 could not be reached for the call. Try again.",
    },
  ] as const)("does not try again when $refusal", async ({ refuse, told }) => {
    using call = setup();
    const { registry, platform, streaming } = call;
    const { devices, socket } = await call.connect();
    if (refuse === undefined)
      streaming.getUrl.mockRejectedValueOnce(
        new EnvironmentAuthInvalidError({
          code: "auth_invalid",
          reason: "invalid_credential",
          traceId: "trace",
        }),
      );
    socket.disconnect();
    await vi.advanceTimersByTimeAsync(500);
    if (refuse !== undefined) (await call.socket(1)).event(refuse);
    expect(registry.getSnapshot().size).toBe(0);
    expectReleased(call, devices, call.sockets.at(-1)!);
    const { length } = call.sockets;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(call.sockets.length).toBe(length);
    expect(streaming.reportFailed.mock.calls.map(([, { message }]) => message)).toEqual([told]);
    expect(platform.reportDropped).not.toHaveBeenCalled();
    expect((await call.connect()).socket.sent()[0]).toHaveProperty("rejoinOf", "call-1");
  });

  /** How often the server was asked whether it is still there. */
  const asked = (socket: ReturnType<typeof fakeSocket>) =>
    socket.sent().filter(({ type }) => type === "ping").length;
  const answer = (socket: ReturnType<typeof fakeSocket>) => socket.event({ type: "pong" });

  it("keeps a quiet call that is fine when only T3's own connection comes and goes", async () => {
    using call = setup();
    const { devices, socket } = await call.connect();
    const [{ events }] = devices.audios as [(typeof devices.audios)[number]];
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked(socket)).toBe(0);
    call.setLink(false);
    let answers = 0;
    const answerAll = () => {
      for (; answers < asked(socket); answers += 1) answer(socket);
    };
    for (let seconds = 0; seconds < 30; seconds += 1) {
      answerAll();
      await vi.advanceTimersByTimeAsync(1_000);
      events.onMicrophone(new Uint8Array([1, 0]));
    }
    const away = asked(socket);
    expect(away).toBeGreaterThan(5);
    call.setLink(true);
    expect(asked(socket)).toBe(away + 1);
    answerAll();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked(socket)).toBe(away + 1);
    expect(socket.sent().filter((frame) => frame instanceof Uint8Array)).toHaveLength(30);
    expect([call.sockets.length, call.view(request)?.reconnecting]).toEqual([1, false]);
  });

  it.each([
    { when: "at once", survive: async () => {} },
    {
      when: "after a frame that was still on its way",
      survive: async (socket: ReturnType<typeof fakeSocket>) => {
        await vi.advanceTimersByTimeAsync(1_900);
        socket.event({ type: "transcript-partial", text: "Hello" });
      },
    },
    {
      when: "after it had answered",
      survive: async (socket: ReturnType<typeof fakeSocket>) => {
        answer(socket);
        await vi.advanceTimersByTimeAsync(3_000);
      },
    },
    {
      when: "as T3 comes back over another network",
      survive: async (socket: ReturnType<typeof fakeSocket>, call: ReturnType<typeof setup>) => {
        call.setLink(true);
        answer(socket);
      },
    },
  ])("leaves a socket that is dead $when and does not say so", async ({ survive }) => {
    using call = setup();
    const { socket } = await call.connect();
    await vi.advanceTimersByTimeAsync(10_000);
    call.setLink(false);
    await survive(socket, call);
    await vi.advanceTimersByTimeAsync(1_900);
    expect(socket.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(call.view(request)?.reconnecting).toBe(true);
  });

  it("tries the last connection that worked until T3 has found another one", async () => {
    using call = setup();
    const { streaming, view } = call;
    const { socket } = await call.connect();
    socket.disconnect();
    call.setLink(false);
    streaming.getConnection.mockReturnValue(null);
    await vi.advanceTimersByTimeAsync(500);
    expect(streaming.getUrl.mock.lastCall?.[0]).toBe(connection);
    const abandoned = call.sockets[1]!;
    const relay = { ...connection, httpBaseUrl: "https://relay.example.test" };
    streaming.getConnection.mockReturnValue(relay);
    call.setLink(true);
    expect(streaming.getUrl.mock.lastCall?.[0]).toBe(relay);
    (await call.socket(2)).event({ type: "ready", callId: "call-2" });
    expect(view(request)?.reconnecting).toBe(false);
    // React Native cannot close a socket that is still opening, so it can open after all.
    abandoned.close.mockClear();
    abandoned.open();
    expect(abandoned.close).toHaveBeenCalledOnce();
    expect(abandoned.sent()).toEqual([]);
  });

  it("shows what the server says again once", async () => {
    using call = setup();
    const { registry } = call;
    const { socket } = await call.connect();
    const say = (to: typeof socket, replyId: string) => {
      to.event({ type: "reply-started", replyId });
      to.event({
        type: "reply-text",
        replyId,
        delta: "All of them pass.",
        messageId: MessageId.make("answer"),
      });
    };
    say(socket, "call-1:1");
    socket.disconnect();
    expect(registry.serverCall(request)?.phrases).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(500);
    const again = await call.socket(1);
    again.event({ type: "ready", callId: "call-2" });
    say(again, "call-2:1");
    expect(registry.serverCall(request)).toMatchObject({
      callId: "call-2",
      phrases: [{ text: "All of them pass.", messageId: "answer" }],
    });
  });
});

describe("the end of a streaming call", () => {
  it("releases the devices at once when the user hangs up, which is no drop", async () => {
    using call = setup();
    const { registry, platform, streaming } = call;
    const { devices, socket } = await call.connect();
    const stopping = registry.stop(request);
    expect(devices.track.stop).toHaveBeenCalledOnce();
    expect(devices.open.close).toHaveBeenCalledOnce();
    expect(socket.sent().at(-1)).toEqual({ type: "stop" });
    socket.disconnect();
    await stopping;
    expectReleased(call, devices, socket);
    expect(registry.getSnapshot().size).toBe(0);
    expect(platform.reportDropped).not.toHaveBeenCalled();
    expect(streaming.reportFailed).not.toHaveBeenCalled();
    await call.connect();
    expect(call.sockets[1]!.sent()[0]).not.toHaveProperty("rejoinOf");
  });

  it.each([
    {
      ending: "the connection drops",
      end: ({ socket }: Connected, call: ReturnType<typeof setup>) => call.drop(socket),
      drops: [[on("thread"), undefined]],
      failures: [],
      rejoins: true,
    },
    {
      ending: "its audio fails here",
      end: ({ devices }: Connected) => devices.fail(),
      drops: [],
      failures: ["The microphone or speaker stopped working."],
      rejoins: true,
    },
    {
      ending: "the server says that it failed",
      end: ({ socket }: Connected) => socket.event({ type: "closed", error: "Out of credit" }),
      drops: [],
      failures: ["Out of credit"],
      rejoins: false,
    },
    {
      ending: "someone ended it elsewhere",
      end: ({ socket }: Connected) => socket.event({ type: "closed" }),
      drops: [],
      failures: [],
      rejoins: false,
    },
  ])("says what happened and what can be rejoined when $ending", async (expected) => {
    using call = setup();
    const { registry, platform, streaming } = call;
    const connected = await call.connect();
    await expected.end(connected, call);
    expectReleased(call, connected.devices, connected.socket);
    expect(registry.getSnapshot().size).toBe(0);
    expect(platform.reportDropped.mock.calls).toEqual(expected.drops);
    expect(streaming.reportFailed.mock.calls.map(([, { message }]) => message)).toEqual(
      expected.failures,
    );

    const { socket } = await call.connect();
    if (expected.rejoins) expect(socket.sent()[0]).toHaveProperty("rejoinOf", "call-1");
    else expect(socket.sent()[0]).not.toHaveProperty("rejoinOf");
    // It has been rejoined, so another drop is of the new call.
    await call.drop(socket);
    await call.connect();
    expect(call.sockets[2]!.sent()[0]).toHaveProperty("rejoinOf", "call-2");
  });

  it("rejoins a call on the thread it had moved to", async () => {
    using call = setup();
    const { socket } = await call.connect();
    const markets = on("markets");
    socket.event({ type: "switched", threadId: markets.threadId });
    await call.drop(socket);
    expect(call.platform.reportDropped).toHaveBeenCalledExactlyOnceWith(markets, undefined);
    const again = await call.connect({ ...request, ...markets });
    expect(again.socket.sent()[0]).toMatchObject({
      threadId: markets.threadId,
      rejoinOf: "call-1",
    });
  });

  it.each([
    {
      failure: "the server says why",
      end: (socket: ReturnType<typeof fakeSocket>) =>
        socket.event({ type: "closed", error: "Your phone has it.", reason: "on-another-device" }),
      told: "Your phone has it.",
    },
    {
      failure: "the server only says that another device has it",
      end: (socket: ReturnType<typeof fakeSocket>) =>
        socket.event({ type: "closed", reason: "on-another-device" }),
      told: "This thread is on a call on another device. End that one first.",
    },
    {
      failure: "the server cannot be reached",
      end: (socket: ReturnType<typeof fakeSocket>) => socket.disconnect(),
      told: "T3 could not be reached for the call. Try again.",
    },
  ])("begins no call by itself when a rejoin fails and $failure", async ({ end, told }) => {
    using call = setup();
    const { registry, devices } = call;
    await call.drop((await call.connect()).socket);
    const starting = registry.start(request);
    const failed = expect(starting).rejects.toThrow(told);
    devices[1]!.allow();
    const rejoining = await call.socket(1);
    expect(rejoining.sent()[0]).toHaveProperty("rejoinOf", "call-1");
    end(rejoining);
    await failed;
    expect(call.sockets.length).toBe(2);
    expect(registry.getSnapshot().size).toBe(0);
    expect(devices[1]!.track.stop).toHaveBeenCalled();
    expect(devices[1]!.open.close).toHaveBeenCalled();
    // The server decides again at the next press, also whether to begin a new call.
    await call.connect();
    expect(call.sockets[2]!.sent()[0]).toHaveProperty("rejoinOf", "call-1");
  });

  it("never rejoins a call of the other engine", async () => {
    let streams = false;
    using call = setup({ chosen: () => streams });
    const { registry, platform, peers } = call;
    await registry.start(request);
    peers[0]!.onFailed();
    streams = true;
    const { socket } = await call.connect();
    expect(socket.sent()[0]).not.toHaveProperty("rejoinOf");
    await call.drop(socket);
    streams = false;
    await registry.start(request);
    expect(platform.start.mock.lastCall?.[1]).not.toHaveProperty("rejoinOf");
  });

  it.each(["removed", "off"] as const)(
    "ends at once when its environment is %s, which is no drop",
    async (status) => {
      using call = setup();
      const { registry, platform, streaming } = call;
      const held = await call.connect();
      const active = await call.connect({ ...request, ...on("second") });
      call.setCatalog(status);
      expect(registry.getSnapshot().size).toBe(0);
      for (const { devices, socket } of [held, active]) {
        expect(devices.track.stop).toHaveBeenCalledOnce();
        expect(devices.open.close).toHaveBeenCalledOnce();
        // The call's own socket still works, so the server need not wait for a rejoin.
        expect(socket.sent().at(-1)).toEqual({ type: "stop" });
        socket.event({ type: "closed" });
      }
      for (const { devices, socket } of [held, active]) expectReleased(call, devices, socket);
      expect(platform.reportDropped).not.toHaveBeenCalled();
      expect(streaming.reportFailed).not.toHaveBeenCalled();
    },
  );

  it("releases a microphone that is allowed only after its environment was removed", async () => {
    using call = setup();
    const { registry, streaming, devices } = call;
    const starting = registry.start(request);
    call.setCatalog("removed");
    expect(registry.getSnapshot().size).toBe(0);
    expect(devices[0]!.open.close).toHaveBeenCalledOnce();
    devices[0]!.allow();
    await expect(starting).resolves.toBeUndefined();
    expect(devices[0]!.track.stop).toHaveBeenCalledOnce();
    expect(streaming.getUrl).not.toHaveBeenCalled();
  });
});

type Connected = Awaited<ReturnType<ReturnType<typeof setup>["connect"]>>;
