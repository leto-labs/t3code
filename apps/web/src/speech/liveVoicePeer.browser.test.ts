import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import {
  createLiveVoiceRegistry,
  EMPTY_LIVE_VOICE_SERVER_STATE,
  reduceLiveVoiceEvent,
  type LiveVoiceServerState,
} from "@t3tools/client-runtime/live-voice";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LiveVoiceEvent } from "@t3tools/contracts/liveVoice";

import { fakeTimers } from "../../test/render";
import { startLiveVoiceCall } from "../state/liveVoice";
import { createLiveVoicePeer, prepareConnectedChime, sampleLevel } from "./liveVoicePeer";

/** Browsers play and measure audio only after a click, which starting a call always takes. */
const allowAudio = () => userEvent.click(document.body);

/** The other end of a call, over a real connection, with a voice it can switch on. */
async function connectCall() {
  await allowAudio();
  const context = new AudioContext();
  const tone = new OscillatorNode(context, { frequency: 440 });
  const speaker = context.createMediaStreamDestination();
  tone.connect(speaker);
  tone.start();
  const microphone = context.createMediaStreamDestination();
  const events = { onFailed: vi.fn(), onReconnecting: vi.fn() };
  const elements: HTMLAudioElement[] = [];
  const NativeAudio = globalThis.Audio;
  using _audio = vi.spyOn(globalThis, "Audio").mockImplementation(function () {
    const element = new NativeAudio();
    elements.push(element);
    return element;
  });
  const peer = createLiveVoicePeer(events);
  const remote = new RTCPeerConnection();
  remote.addTrack(speaker.stream.getAudioTracks()[0]!, speaker.stream);
  peer.addMedia(microphone.stream);
  await peer.setLocalDescription(await peer.createOffer());
  await peer.waitForIceGathering();
  await remote.setRemoteDescription({ type: "offer", sdp: peer.localDescriptionSdp()! });
  await remote.setLocalDescription();
  await vi.waitFor(() => expect(remote.iceGatheringState).toBe("complete"));
  await peer.setRemoteDescription({ type: "answer", sdp: remote.localDescription!.sdp });
  await vi.waitFor(() => expect(events.onReconnecting).toHaveBeenLastCalledWith(false));
  return {
    peer,
    audio: elements[0]!,
    microphone: microphone.stream.getAudioTracks()[0]!,
    [Symbol.asyncDispose]: async () => {
      peer.close();
      remote.close();
      await context.close();
    },
  };
}

it("mutes the active call audio in place and resumes it immediately", async () => {
  await using call = await connectCall();
  const { peer, audio } = call;
  await vi.waitFor(() => expect(audio.srcObject).not.toBeNull());
  const stream = audio.srcObject;
  peer.hold();
  expect(audio.muted).toBe(true);
  expect(audio.srcObject).toBe(stream);
  peer.resume();
  expect(audio.muted).toBe(false);
  expect(audio.srcObject).toBe(stream);
});

it("silences the speaker completely and leaves the microphone on", async () => {
  await using call = await connectCall();
  const { peer, audio, microphone } = call;
  peer.setPlaybackMuted(true);
  expect(audio.muted).toBe(true);
  expect(microphone.enabled).toBe(true);
  peer.hold();
  peer.resume();
  expect(audio.muted).toBe(true);
  peer.setPlaybackMuted(false);
  expect(audio.muted).toBe(false);
});

/** A connection whose state and channel the test plays, and what the browser is asked for sound. */
function fakeCall() {
  const stack = new DisposableStack();
  const NativeConnection = globalThis.RTCPeerConnection;
  const connection = new NativeConnection();
  let state: RTCPeerConnectionState = "new";
  let channel: RTCDataChannel | undefined;
  const createDataChannel = connection.createDataChannel.bind(connection);
  stack.use(
    vi
      .spyOn(connection, "createDataChannel")
      .mockImplementation((label) => (channel = createDataChannel(label))),
  );
  stack.use(
    vi.spyOn(globalThis, "RTCPeerConnection").mockImplementation(function () {
      return connection;
    }),
  );
  stack.use(
    vi.spyOn(NativeConnection.prototype, "connectionState", "get").mockImplementation(() => state),
  );
  return {
    channel: () => channel!,
    changeState: (next: RTCPeerConnectionState) => {
      state = next;
      connection.dispatchEvent(new Event("connectionstatechange"));
    },
    close: stack.use(vi.spyOn(AudioContext.prototype, "close")),
    resume: stack.use(vi.spyOn(AudioContext.prototype, "resume")),
    start: stack.use(vi.spyOn(OscillatorNode.prototype, "start")),
    warn: stack.use(vi.spyOn(console, "warn").mockReturnValue(undefined)),
    debug: stack.use(vi.spyOn(console, "debug").mockReturnValue(undefined)),
    [Symbol.dispose]: () => stack.dispose(),
  };
}

it.each(["allowed", "blocked", "on hold"] as const)(
  "chimes once when a call connects and its sound is %s",
  async (sound) => {
    await allowAudio();
    using call = fakeCall();
    if (sound === "blocked") {
      call.resume.mockRejectedValue(new DOMException("Audio blocked", "NotAllowedError"));
      using _state = vi.spyOn(AudioContext.prototype, "state", "get").mockReturnValue("suspended");
      await connects();
    } else await connects();

    async function connects() {
      const events = { onFailed: vi.fn(), onReconnecting: vi.fn() };
      const chime = prepareConnectedChime();
      // Asked for in the click, long before anything connects.
      expect(call.resume).toHaveBeenCalledOnce();
      const peer = createLiveVoicePeer(events, () => chime);
      try {
        peer.addMedia(new MediaStream());
        if (sound === "on hold") peer.hold();
        call.changeState("connected");
        await vi.waitFor(() => expect(call.close).toHaveBeenCalledOnce());
        expect(call.start).toHaveBeenCalledTimes(sound === "allowed" ? 2 : 0);
        // Silence always says why.
        expect(call.warn).toHaveBeenCalledTimes(sound === "blocked" ? 1 : 0);
        expect(call.debug).toHaveBeenCalledTimes(sound === "on hold" ? 1 : 0);
        call.changeState("disconnected");
        call.changeState("connected");
        await Promise.resolve();
        expect(call.start).toHaveBeenCalledTimes(sound === "allowed" ? 2 : 0);
        expect(events.onReconnecting.mock.calls).toEqual([[false], [true], [false]]);
        expect(events.onFailed).not.toHaveBeenCalled();
      } finally {
        peer.close();
      }
    }
  },
);

it("waits two seconds for slow audio, and leaves none running for a call that never connects", async () => {
  await allowAudio();
  using call = fakeCall();
  let state: AudioContextState = "suspended";
  using _state = vi.spyOn(AudioContext.prototype, "state", "get").mockImplementation(() => state);
  call.resume.mockReturnValue(new Promise(() => undefined));
  using _timers = fakeTimers();
  const chime = prepareConnectedChime()!;
  const playing = chime.play(() => true);
  await vi.advanceTimersByTimeAsync(1_900);
  expect(call.close).not.toHaveBeenCalled();
  state = "running";
  await vi.advanceTimersByTimeAsync(100);
  await playing;
  expect(call.start).toHaveBeenCalledTimes(2);

  prepareConnectedChime();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(call.close).toHaveBeenCalledTimes(2);
});

it("asks for the chime's sound within the click on Call, before the microphone answers", async () => {
  using call = fakeCall();
  using microphone = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockRejectedValue(new DOMException("No microphone", "NotFoundError"));
  startLiveVoiceCall({
    environmentId: EnvironmentId.make("chime"),
    threadId: ThreadId.make("chime"),
  });
  expect(call.resume).toHaveBeenCalledOnce();
  expect(microphone).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(call.close).toHaveBeenCalledOnce());
});

it("keeps Codex v3 barge-in local and restores audio for an okay and the next reply", async () => {
  using call = fakeCall();
  using send = vi.spyOn(RTCDataChannel.prototype, "send").mockReturnValue(undefined);
  using _open = vi.spyOn(RTCDataChannel.prototype, "readyState", "get").mockReturnValue("open");
  const audio = new Audio();
  using _audio = vi.spyOn(globalThis, "Audio").mockImplementation(function () {
    return audio;
  });
  const target = { environmentId: EnvironmentId.make("barge-in"), threadId: ThreadId.make("call") };
  const microphone = new MediaStream();
  let publishState: ((state: LiveVoiceServerState) => void) | undefined;
  let state = EMPTY_LIVE_VOICE_SERVER_STATE;
  const tell = (event: LiveVoiceEvent) => {
    state = reduceLiveVoiceEvent(state, event);
    publishState?.(state);
  };
  const registry = createLiveVoiceRegistry({
    acquireMedia: async () => ({ stream: microphone, tracks: [] }),
    createPeer: (events) => ({
      ...createLiveVoicePeer(events),
      createOffer: async () => ({ sdp: "offer" }),
      setLocalDescription: async () => {},
      waitForIceGathering: async () => {},
      setRemoteDescription: async () => {},
    }),
    startMeter: () => () => {},
    newAttemptId: () => "attempt",
    prepare: async () => {},
    start: async () => ({ callId: "call", answerSdp: "answer" }),
    configure: async () => {},
    sendText: async () => {},
    stop: async () => {},
    followServerState: (_, onState) => {
      publishState = onState;
      return () => {};
    },
    reportDropped: vi.fn(),
  });
  await registry.start(target);
  try {
    using _timers = fakeTimers();
    const receive = (frame: unknown) =>
      call.channel().dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
    const phrase = { type: "transcript", threadId: target.threadId, callId: "call" } as const;
    tell({
      type: "snapshot",
      calls: [{ threadId: target.threadId, callId: "call", status: "active", handoffs: [] }],
    });

    receive({ type: "response.started", response: { id: "first" } });
    tell({ ...phrase, role: "assistant", text: "The build runs in three", done: false });
    receive({ type: "input_audio.speech_started", item_id: "okay" });
    await vi.advanceTimersByTimeAsync(200);
    expect(audio.muted).toBe(true);
    tell({ ...phrase, role: "user", text: " Okay.", done: false });
    tell({ ...phrase, role: "user", text: "Okay.", done: true, messageId: MessageId.make("okay") });
    expect(audio.muted).toBe(false);

    tell({ ...phrase, role: "user", text: "Wait, change the build", done: false });
    expect(audio.muted).toBe(true);
    receive({ type: "output_audio.playback.started", response_id: "first" });
    receive({ type: "response.completed", response: { id: "first" } });
    receive({ type: "output_audio.playback.stopped", response_id: "first" });
    expect(audio.muted).toBe(true);
    receive({ type: "output_audio.playback.started", response_id: "second" });
    expect(audio.muted).toBe(false);

    expect(send).not.toHaveBeenCalled();
  } finally {
    await registry.stop(target);
  }
});

it.each([
  { finds: "an outside address", candidates: ["host", "srflx"], after: 200 },
  { finds: "only local addresses", candidates: ["host", "tcp"], after: 2_500 },
  { finds: "everything", candidates: ["host"], complete: true, after: 0 },
])("offers after $after ms when it finds $finds", async ({ candidates, complete, after }) => {
  const NativeConnection = globalThis.RTCPeerConnection;
  const connection = new NativeConnection();
  using _connection = vi.spyOn(globalThis, "RTCPeerConnection").mockImplementation(function () {
    return connection;
  });
  let state: RTCIceGatheringState = "gathering";
  using _state = vi
    .spyOn(NativeConnection.prototype, "iceGatheringState", "get")
    .mockImplementation(() => state);
  using _timers = fakeTimers();
  const peer = createLiveVoicePeer({ onFailed: vi.fn(), onReconnecting: vi.fn() });
  try {
    const find = (kind: string) =>
      connection.dispatchEvent(
        new RTCPeerConnectionIceEvent("icecandidate", {
          candidate: new RTCIceCandidate({
            sdpMid: "0",
            candidate: {
              host: "candidate:1 1 udp 2122260223 192.168.1.2 50000 typ host",
              srflx:
                "candidate:2 1 udp 1686052607 203.0.113.5 50000 typ srflx raddr 0.0.0.0 rport 0",
              tcp: "candidate:3 1 tcp 1518280447 203.0.113.5 9 typ srflx raddr 0.0.0.0 rport 0 tcptype active",
            }[kind]!,
          }),
        }),
      );
    const finished = vi.fn();
    // Candidates can arrive before anyone waits for them.
    for (const kind of candidates) find(kind);
    const waiting = peer.waitForIceGathering().then(finished);
    if (complete) {
      state = "complete";
      connection.dispatchEvent(new Event("icegatheringstatechange"));
    }
    if (after > 0) {
      await vi.advanceTimersByTimeAsync(after - 1);
      expect(finished).not.toHaveBeenCalled();
      // Another one does not start the wait over.
      if (after === 200) find("srflx");
      await vi.advanceTimersByTimeAsync(1);
    }
    await waiting;
    expect(finished).toHaveBeenCalledOnce();
  } finally {
    peer.close();
  }
});

it.each(["closes", "fails"] as const)(
  "stops waiting for addresses and drops its timers when the call %s",
  async (ending) => {
    let state: RTCPeerConnectionState = "new";
    const NativeConnection = globalThis.RTCPeerConnection;
    const connection = new NativeConnection();
    using _connection = vi.spyOn(globalThis, "RTCPeerConnection").mockImplementation(function () {
      return connection;
    });
    using _state = vi
      .spyOn(NativeConnection.prototype, "connectionState", "get")
      .mockImplementation(() => state);
    using _timers = fakeTimers();
    const peer = createLiveVoicePeer({ onFailed: vi.fn(), onReconnecting: vi.fn() });
    const find = () =>
      connection.dispatchEvent(
        new RTCPeerConnectionIceEvent("icecandidate", {
          candidate: new RTCIceCandidate({
            sdpMid: "0",
            candidate:
              "candidate:2 1 udp 1686052607 203.0.113.5 50000 typ srflx raddr 0.0.0.0 rport 0",
          }),
        }),
      );
    const waiting = peer.waitForIceGathering();
    find();
    expect(vi.getTimerCount()).toBe(2);
    if (ending === "closes") peer.close();
    else {
      state = "failed";
      connection.dispatchEvent(new Event("connectionstatechange"));
    }
    await waiting;
    find();
    await peer.waitForIceGathering();
    expect(vi.getTimerCount()).toBe(0);
    peer.close();
  },
);

it("measures loudness as a level from 0 to 1", async () => {
  await allowAudio();
  const context = new AudioContext();
  await using _context = { [Symbol.asyncDispose]: () => context.close() };
  const output = context.createMediaStreamDestination();
  const tone = new OscillatorNode(context, { frequency: 440 });
  const gain = new GainNode(context, { gain: 0.5 });
  tone.connect(gain).connect(output);
  tone.start();
  const levels: number[] = [];
  const stop = sampleLevel(output.stream, 20, (level) => levels.push(level));
  // A sine at half scale has a root mean square of 0.35.
  await vi.waitFor(() => expect(levels.at(-1)).toBeCloseTo(0.35, 1));
  stop();
});
