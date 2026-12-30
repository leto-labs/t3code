import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { stubGlobal } from "../../test/render";
import { createStreamingVoiceAudio, prepareStreamingVoiceOutput } from "./streamingVoiceAudio";

const tone =
  (hz: number, amplitude = 0.5) =>
  (seconds: number) =>
    amplitude * Math.sin(2 * Math.PI * hz * seconds);

const reply = (ms: number, sound = tone(440)) =>
  new Uint8Array(
    Int16Array.from({ length: ms * 24 }, (_, i) => Math.round(sound(i / 24_000) * 32_767)).buffer,
  );

const lastSound = (samples: Float32Array) => samples.findLastIndex((sample) => sample !== 0);

/** Records what a context sends to the speaker, with the frame each block began at. */
const RECORDER = `registerProcessor("recorder", class extends AudioWorkletProcessor {
  process([[input]]) {
    if (input) this.port.postMessage({ frame: currentFrame, samples: input.slice() });
    return true;
  }
});`;

it("streams the microphone and silences the speaker at a voice, in a real graph", async () => {
  // Browsers play audio only after a click, which starting a call always takes.
  await userEvent.click(document.body);
  await using resources = new AsyncDisposableStack();
  let tap: AudioNode | undefined;
  class TappedContext extends AudioContext {
    override get destination() {
      return (tap ?? super.destination) as AudioDestinationNode;
    }
  }
  const output = (() => {
    using _context = stubGlobal("AudioContext", TappedContext);
    return prepareStreamingVoiceOutput();
  })();
  const { context } = output;
  const url = URL.createObjectURL(new Blob([RECORDER], { type: "text/javascript" }));
  resources.defer(() => URL.revokeObjectURL(url));
  await context.audioWorklet.addModule(url);
  const recorder = new AudioWorkletNode(context, "recorder");
  const recorded: { readonly frame: number; readonly samples: Float32Array }[] = [];
  recorder.port.onmessage = ({ data }) => recorded.push(data);
  recorder.connect(context.destination);
  tap = recorder;

  const room = new AudioContext();
  resources.defer(() => room.close());
  const speaker = new OscillatorNode(room, { frequency: 200 });
  const mouth = new GainNode(room, { gain: 0 });
  const microphone = room.createMediaStreamDestination();
  speaker.connect(mouth).connect(microphone);
  speaker.start();

  const onMicrophone = vi.fn<(pcm: Uint8Array) => void>();
  const onReplyPlayed = vi.fn<(replyId: string) => void>();
  const silencedAt: number[] = [];
  const silence = (act: () => void) => {
    silencedAt.push(context.currentTime * context.sampleRate);
    act();
  };
  const onSpeech = vi.fn((event: "sound" | "started" | "stopped") => {
    if (event === "started") silence(() => audio.setPaused(true));
  });
  const audio = createStreamingVoiceAudio(
    microphone.stream,
    { onMicrophone, onSpeech, onSounding: () => {}, onReplyPlayed },
    { output },
  );
  resources.defer(() => audio.close());

  const msToSilence = () => {
    const at = silencedAt.at(-1)!;
    const block = recorded.findLast(({ samples }) => samples.some((sample) => sample !== 0))!;
    return ((block.frame + lastSound(block.samples) + 1 - at) / context.sampleRate) * 1_000;
  };
  const isSilent = () =>
    expect(recorded.slice(-20).every(({ samples }) => samples.every((s) => s === 0))).toBe(true);

  audio.play("short", reply(100));
  audio.finish("short");
  audio.play("long", reply(20_000));
  await vi.waitFor(() => expect(onReplyPlayed.mock.calls).toEqual([["short"]]));
  await vi.waitFor(() => expect(audio.position()?.playedMs).toBeGreaterThan(50));

  mouth.gain.value = 0.3;
  await vi.waitFor(() => expect(onSpeech.mock.lastCall?.[0]).toBe("started"));
  await vi.waitFor(isSilent);
  const afterVoice = msToSilence();
  mouth.gain.value = 0;

  audio.setPaused(false);
  await vi.waitFor(() => expect(isSilent).toThrow());
  silence(() => audio.drop(["long"]));
  await vi.waitFor(isSilent);
  const afterDrop = msToSilence();
  // Seconds were still queued. How fast it fades is certain only on the unit tests' clock; this
  // allows for a busy machine, and is typically under 20 ms.
  expect(afterVoice).toBeLessThan(150);
  expect(afterDrop).toBeLessThan(150);
  expect(audio.position()).toBeNull();
  expect(onReplyPlayed).toHaveBeenCalledOnce();

  const chunks = onMicrophone.mock.calls.map(([pcm]) => pcm);
  expect(new Set(chunks.map((pcm) => pcm.byteLength))).toEqual(new Set([640]));
  const loudest = Math.max(...chunks.flatMap((pcm) => [...new Int16Array(pcm.buffer)]));
  expect(loudest / 32_767).toBeCloseTo(0.3, 1);
  audio.close();
  expect(context.state).not.toBe("running");
  expect(microphone.stream.getAudioTracks()[0]?.readyState).toBe("live");
});
