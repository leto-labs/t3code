import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { fakeTimers } from "../../test/render";
import { createLiveVoicePeer, sampleLevel } from "./liveVoicePeer";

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

it("changes speaker gain and mute independently of the active microphone", async () => {
  await using call = await connectCall();
  const { peer, audio, microphone } = call;
  peer.setPlaybackDuck(true);
  expect(audio.volume).toBe(0.15);
  peer.setPlaybackPaused(true);
  peer.setPlaybackDuck(false);
  expect(audio.muted).toBe(true);
  expect(audio.volume).toBe(1);
  expect(microphone.enabled).toBe(true);
  peer.hold();
  peer.resume();
  expect(audio.muted).toBe(true);
  peer.setPlaybackPaused(false);
  expect(audio.muted).toBe(false);
});

it.each(["enabled", "disabled", "blocked"] as const)(
  "handles the ready chime when sound is %s",
  async (sound) => {
    await allowAudio();
    let state: RTCPeerConnectionState = "new";
    const NativeConnection = globalThis.RTCPeerConnection;
    const connection = new NativeConnection();
    using _connection = vi.spyOn(globalThis, "RTCPeerConnection").mockImplementation(function () {
      return connection;
    });
    using _state = vi
      .spyOn(NativeConnection.prototype, "connectionState", "get")
      .mockImplementation(() => state);
    using close = vi.spyOn(AudioContext.prototype, "close");
    using resume = vi.spyOn(AudioContext.prototype, "resume");
    using start = vi.spyOn(OscillatorNode.prototype, "start");
    if (sound === "blocked")
      resume.mockRejectedValueOnce(new DOMException("Audio blocked", "NotAllowedError"));
    const events = { onFailed: vi.fn(), onReconnecting: vi.fn() };
    const preference = vi.fn(() => sound !== "disabled");
    const peer = createLiveVoicePeer(events, preference);
    try {
      const changeState = (next: RTCPeerConnectionState) => {
        state = next;
        connection.dispatchEvent(new Event("connectionstatechange"));
      };
      changeState("connected");
      if (sound !== "disabled") await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect(resume).toHaveBeenCalledTimes(sound === "disabled" ? 0 : 1);
      expect(start).toHaveBeenCalledTimes(sound === "enabled" ? 2 : 0);
      changeState("disconnected");
      changeState("connected");
      expect(preference).toHaveBeenCalledOnce();
      expect(events.onReconnecting.mock.calls).toEqual([[false], [true], [false]]);
      expect(events.onFailed).not.toHaveBeenCalled();
    } finally {
      peer.close();
    }
  },
);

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
