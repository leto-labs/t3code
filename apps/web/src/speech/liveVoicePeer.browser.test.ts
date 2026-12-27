import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { stubGlobal } from "../../test/render";
import { createLiveVoicePeer, sampleLevel } from "./liveVoicePeer";

/** Browsers play and measure audio only after a click, which starting a call always takes. */
const allowAudio = () => userEvent.click(document.body);

/** The other end of a call, over a real connection, with a voice it can switch on. */
async function connectCall() {
  await allowAudio();
  const context = new AudioContext();
  const voice = new GainNode(context, { gain: 0 });
  const tone = new OscillatorNode(context, { frequency: 440 });
  const speaker = context.createMediaStreamDestination();
  tone.connect(voice).connect(speaker);
  tone.start();
  const microphone = context.createMediaStreamDestination();
  const events = { onFailed: vi.fn(), onReconnecting: vi.fn(), onResponseWaiting: vi.fn() };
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
    events,
    audio: elements[0]!,
    player: elements[1]!,
    speak: (speaking: boolean) => {
      voice.gain.value = speaking ? 0.5 : 0;
    },
    [Symbol.asyncDispose]: async () => {
      peer.close();
      remote.close();
      await context.close();
    },
  };
}

it("goes live at once on resume and plays what was missed only when asked", async () => {
  await using call = await connectCall();
  const { peer, events, audio, player, speak } = call;
  const live = () => audio.srcObject !== null && !audio.muted && !audio.paused;
  await vi.waitFor(() => expect(live()).toBe(true));
  expect(peer.hold()).toBe(true);
  expect(audio.muted).toBe(true);
  expect(peer.resume()).toBe(false);
  expect(live()).toBe(true);

  peer.hold();
  speak(true);
  await vi.waitFor(() => expect(events.onResponseWaiting).toHaveBeenCalledOnce(), 5_000);
  const heard = Promise.withResolvers<void>();
  setTimeout(heard.resolve, 700);
  await heard.promise;
  speak(false);
  expect(peer.resume()).toBe(true);
  expect(audio.muted).toBe(false);
  expect(player.src).toBe("");

  // A second hold cuts the playback short, and what is left can still be played.
  const cutShort = peer.playMissed();
  await vi.waitFor(() => expect(player.src).toMatch(/^blob:/));
  peer.hold();
  await cutShort;
  expect(peer.resume()).toBe(true);
  await peer.playMissed();
  expect(live()).toBe(true);
  peer.hold();
  expect(peer.resume()).toBe(false);
});

it("lets the other side talk over what was missed, then goes on with it", async () => {
  await using call = await connectCall();
  const { peer, player, speak } = call;
  using recordings = fakeRecordings();
  peer.hold();
  speak(true);
  await recordings.recorders[0]!.record(1);
  speak(false);
  peer.resume();
  using play = vi.spyOn(player, "play").mockResolvedValue(undefined);
  using pause = vi.spyOn(player, "pause");
  const played = peer.playMissed();
  await vi.waitFor(() => expect(play).toHaveBeenCalledOnce(), 5_000);
  speak(true);
  await vi.waitFor(() => expect(pause).toHaveBeenCalled(), 5_000);
  speak(false);
  await vi.waitFor(() => expect(play.mock.calls.length).toBeGreaterThan(1), 5_000);
  player.dispatchEvent(new Event("ended"));
  await played;
  peer.hold();
  expect(peer.resume()).toBe(false);
});

const MiB = 1024 * 1024;

/** Recorders that take the sizes a test gives them, and replays that last until it ends them. */
function fakeRecordings() {
  const recorders: FakeRecorder[] = [];
  class FakeRecorder extends EventTarget {
    static readonly isTypeSupported = () => true;
    state = "inactive";
    constructor() {
      super();
      recorders.push(this);
    }
    start = () => void (this.state = "recording");
    resume = () => void (this.state = "recording");
    pause = () => void (this.state = "paused");
    stop = () => {
      this.state = "inactive";
      queueMicrotask(() => this.dispatchEvent(new Event("stop")));
    };
    async record(...sizes: ReadonlyArray<number>) {
      await vi.waitFor(() => expect(this.state).toBe("recording"), 5_000);
      for (const size of sizes) {
        const data = new Blob([new Uint8Array(size * MiB)]);
        this.dispatchEvent(Object.assign(new Event("dataavailable"), { data }));
      }
    }
  }
  const stack = new DisposableStack();
  stack.use(stubGlobal("MediaRecorder", FakeRecorder));
  const played: number[] = [];
  const createObjectURL = URL.createObjectURL.bind(URL);
  stack.use(
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      played.push((blob as Blob).size / MiB);
      return createObjectURL(new MediaSource());
    }),
  );
  return { recorders, played, [Symbol.dispose]: () => stack.dispose() };
}

it("keeps at most 8 MiB across holds, and never past a chunk it left out", async () => {
  await using call = await connectCall();
  const { peer, player, speak } = call;
  using recordings = fakeRecordings();
  const { recorders, played } = recordings;
  using _play = vi.spyOn(player, "play").mockResolvedValue(undefined);
  const playMissed = async (...sizes: ReadonlyArray<number>) => {
    const before = played.length;
    const playing = peer.playMissed();
    for (const count of sizes.keys()) {
      await vi.waitFor(() => expect(played).toHaveLength(before + count + 1), 5_000);
      player.dispatchEvent(new Event("ended"));
    }
    await playing;
    expect(played.slice(before)).toEqual(sizes);
  };

  speak(true);
  peer.hold();
  await recorders[0]!.record(5, 4, 1);
  expect(recorders[0]!.state).toBe("inactive");
  peer.resume();
  // The second hold shares what the first recording left.
  peer.hold();
  await recorders[1]!.record(4, 2);
  peer.resume();
  await playMissed(5);

  // What was played or dismissed gives its space back.
  peer.hold();
  await recorders.at(-1)!.record(7);
  peer.resume();
  peer.dismissMissed();
  peer.hold();
  await recorders.at(-1)!.record(8);
  peer.resume();
  await playMissed(8);
});

it("stays live when what was missed cannot play", async () => {
  await using call = await connectCall();
  const { peer, events, audio, player, speak } = call;
  peer.hold();
  speak(true);
  await vi.waitFor(() => expect(events.onResponseWaiting).toHaveBeenCalled(), 5_000);
  using _broken = vi.spyOn(player, "play").mockRejectedValue(new Error("NotSupportedError"));
  using _stuck = vi.spyOn(MediaRecorder.prototype, "stop").mockImplementation(() => {
    throw new Error("InvalidStateError");
  });
  expect(peer.resume()).toBe(true);
  await peer.playMissed();
  expect(audio.srcObject).not.toBeNull();
  expect(audio.muted).toBe(false);
});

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
