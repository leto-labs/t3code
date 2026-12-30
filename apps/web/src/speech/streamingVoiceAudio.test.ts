import { expect, it, vi } from "vite-plus/test";

import { createStreamingVoiceAudio } from "./streamingVoiceAudio";

const QUANTUM = 128;
const tone =
  (hz: number, amplitude = 0.5) =>
  (seconds: number) =>
    amplitude * Math.sin(2 * Math.PI * hz * seconds);

const reply = (ms: number, sound = tone(440)) =>
  new Uint8Array(
    Int16Array.from({ length: ms * 24 }, (_, i) => Math.round(sound(i / 24_000) * 32_767)).buffer,
  );

/** One loud syllable after another, like speech, in level only. */
const voice = (amplitude: number) => (seconds: number) =>
  tone(200, amplitude)(seconds) * (0.6 + 0.4 * Math.sin(2 * Math.PI * 4 * seconds));

const noise = (amplitude: number) => {
  let seed = 1;
  return () => {
    seed = (seed * 16_807) % 2_147_483_647;
    return (seed / 1_073_741_823.5 - 1) * amplitude;
  };
};

const steepest = (samples: Float32Array) =>
  samples.reduce(
    (most, sample, i) => Math.max(most, Math.abs(sample - (samples[i - 1] ?? sample))),
    0,
  );

/** A 440 Hz reply never moves faster between samples, not even while it fades. */
const NO_CLICK = 0.032;

type Port = {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage: (data: unknown) => void;
};
type Processor = {
  port: Port;
  process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
};

const registered = Promise.withResolvers<new () => Processor>();

/**
 * The whole of a call's audio on a clock that the test turns, so that every sample is certain.
 * Messages between the threads take `delayMs`.
 */
async function openCall({ sampleRate = 48_000, outputLatency = 0, delayMs = 0 } = {}) {
  using setup = new DisposableStack();
  setup.defer(() => vi.unstubAllGlobals());
  let frame = 0;
  const late: { readonly at: number; readonly deliver: () => void }[] = [];
  const link = { delayMs };
  const send = (deliver: () => void) => {
    if (link.delayMs === 0 && late.length === 0) deliver();
    else late.push({ at: frame + (link.delayMs * sampleRate) / 1_000, deliver });
  };
  const deliverLate = () => {
    while (late.length > 0 && late[0]!.at <= frame) late.shift()!.deliver();
  };
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("sampleRate", sampleRate);
  vi.stubGlobal("currentFrame", 0);
  vi.stubGlobal("registerProcessor", (_: string, processor: new () => Processor) =>
    registered.resolve(processor),
  );
  vi.stubGlobal(
    "AudioWorkletProcessor",
    class {
      port: Port = { onmessage: null, postMessage() {} };
    },
  );
  await import("./streamingVoiceWorklet");
  const Processor = await registered.promise;
  let processor!: Processor;
  const nodePort: Port = {
    onmessage: null,
    postMessage: (data) => send(() => processor.port.onmessage?.({ data })),
  };
  vi.stubGlobal(
    "AudioWorkletNode",
    class {
      port = nodePort;
      connect() {}
      disconnect() {}
      constructor() {
        processor = new Processor();
        processor.port.postMessage = (data) => send(() => nodePort.onmessage?.({ data }));
      }
    },
  );
  const context = new (class extends EventTarget {
    state: AudioContextState = "running";
    readonly sampleRate = sampleRate;
    outputLatency = outputLatency;
    get currentTime() {
      return frame / sampleRate;
    }
    createMediaStreamSource() {
      return { connect: (node: unknown) => node, disconnect() {} };
    }
    resume = async () => {};
    become(state: AudioContextState) {
      this.state = state;
      this.dispatchEvent(new Event("statechange"));
    }
  })();
  const events = {
    onMicrophone: vi.fn<(pcm: Uint8Array) => void>(),
    onSpeech: vi.fn<(event: "sound" | "started" | "stopped", loudness?: number) => void>(),
    onSounding: vi.fn<(replyId: string | null) => void>(),
    onReplyPlayed: vi.fn<(replyId: string) => void>(),
  };
  const onFailed = vi.fn<(error: unknown) => void>();
  const audio = createStreamingVoiceAudio({} as MediaStream, events, {
    output: { context: context as unknown as AudioContext, loaded: Promise.resolve(), close() {} },
    onFailed,
  });
  await vi.waitFor(() => expect(processor).toBeDefined());
  const resources = setup.move();
  return {
    audio,
    context,
    link,
    onFailed,
    ...events,
    /** What it said of the user so far. */
    speech: () => events.onSpeech.mock.calls.map(([event]) => event),
    /** Lets time pass and returns what the speaker got. The microphone hears `sound`. */
    run: (
      ms: number,
      sound: (seconds: number, output: number) => number = () => 0,
      afterEach?: () => void,
    ) => {
      const played = new Float32Array(Math.ceil((ms * sampleRate) / 1_000 / QUANTUM) * QUANTUM);
      for (let at = 0; at < played.length; at += QUANTUM) {
        deliverLate();
        const output = played.subarray(at, at + QUANTUM);
        const input = Float32Array.from({ length: QUANTUM }, (_, i) =>
          sound((frame + i) / sampleRate, played[at + i - QUANTUM] ?? 0),
        );
        Reflect.set(globalThis, "currentFrame", frame);
        processor.process([[input]], [[output]]);
        frame += QUANTUM;
        deliverLate();
        afterEach?.();
      }
      return played;
    },
    [Symbol.dispose]: () => {
      audio.close();
      resources.dispose();
    },
  };
}

const lastSound = (samples: Float32Array) => samples.findLastIndex((sample) => sample !== 0);

it.each([48_000, 44_100, 16_000])(
  "plays chunks of any size at %i Hz without a seam, even when one splits a sample",
  async (sampleRate) => {
    using call = await openCall({ sampleRate });
    const pcm = reply(400);
    let size = 0;
    for (let from = 0; from < pcm.length; from += size) {
      size = 1 + ((from * 7) % 997);
      call.audio.play("a", pcm.subarray(from, from + size));
    }
    call.audio.finish("a");
    const output = call.run(450);

    const perMs = sampleRate / 1_000;
    const steady = output.subarray(10 * perMs, 390 * perMs);
    let sin = 0;
    let cos = 0;
    const angle = (i: number) => (2 * Math.PI * 440 * i) / sampleRate;
    steady.forEach((sample, i) => {
      sin += (2 * sample * Math.sin(angle(i))) / steady.length;
      cos += (2 * sample * Math.cos(angle(i))) / steady.length;
    });
    expect(Math.hypot(sin, cos)).toBeCloseTo(0.5, 2);
    const worst = steady.reduce(
      (most, sample, i) =>
        Math.max(most, Math.abs(sample - sin * Math.sin(angle(i)) - cos * Math.cos(angle(i)))),
      0,
    );
    expect(worst).toBeLessThan(0.005);
    expect(lastSound(output) / perMs).toBeCloseTo(400, -1);
  },
);

it("starts with 40 ms in hand, and goes on where it stopped when audio comes late", async () => {
  using call = await openCall();
  const pcm = reply(500);
  const ms = (from: number, to: number) => pcm.subarray(from * 48, to * 48);
  call.audio.play("a", ms(0, 39));
  expect(lastSound(call.run(20))).toBe(-1);
  call.audio.play("a", ms(39, 60));
  const early = call.run(200);
  // The last millisecond, faded out by now, waits in the filter for what follows it.
  expect(lastSound(early) / 48).toBeCloseTo(58.7, 0);
  expect(call.audio.position()).toEqual({ replyId: "a", playedMs: 58 });
  // The reply is still queued, but nobody hears it.
  expect(call.onSounding.mock.calls).toEqual([["a"], [null]]);
  call.audio.play("a", ms(60, 500));
  call.audio.finish("a");
  const late = call.run(500);
  expect((lastSound(early) + lastSound(late)) / 48).toBeCloseTo(500, 0);
  expect(Math.max(steepest(early), steepest(late))).toBeLessThan(NO_CLICK);
  expect(call.onSounding.mock.calls.slice(2)).toEqual([["a"], [null]]);
  expect(call.onReplyPlayed).toHaveBeenCalledExactlyOnceWith("a");
});

it("plays replies in order and counts only what was heard", async () => {
  using call = await openCall({ outputLatency: 0.1 });
  call.audio.play("a", reply(200));
  call.audio.play("b", reply(200));
  call.audio.finish("b");
  call.audio.finish("a");
  expect(call.audio.position()).toEqual({ replyId: "a", playedMs: 0 });
  call.run(96);
  expect(call.audio.position()).toEqual({ replyId: "a", playedMs: 0 });
  call.run(80);
  expect(call.audio.position()).toEqual({ replyId: "a", playedMs: 76 });
  call.run(88);
  // All of it has left for the speaker, which is still sounding.
  expect(call.onReplyPlayed).not.toHaveBeenCalled();
  expect(call.audio.position()?.replyId).toBe("a");
  call.run(80);
  expect(call.onReplyPlayed.mock.calls).toEqual([["a"]]);
  expect(call.audio.position()).toEqual({ replyId: "b", playedMs: 44 });
  call.run(200);
  expect(call.onReplyPlayed.mock.calls).toEqual([["a"], ["b"]]);
  expect(call.onSounding.mock.calls).toEqual([["a"], ["b"], [null]]);
  expect(call.audio.position()).toBeNull();
});

it("fades out on pause and drop, resumes in place, and never reports a dropped reply", async () => {
  using call = await openCall();
  call.audio.play("a", reply(300));
  call.audio.finish("a");
  call.audio.play("b", reply(300));
  const before = call.run(96);
  call.audio.setPaused(true);
  const pausing = call.run(200);
  expect(lastSound(pausing) / 48).toBeLessThanOrEqual(5);
  const paused = call.audio.position();
  expect(paused?.replyId).toBe("a");
  expect(paused?.playedMs).toBeCloseTo(101, -1);
  call.run(200);
  expect(call.audio.position()).toEqual(paused);

  call.audio.setPaused(false);
  const resumed = call.run(96);
  expect(lastSound(resumed)).toBe(resumed.length - 1);
  call.audio.drop(["a", "b"]);
  call.audio.play("b", reply(300));
  call.audio.finish("b");
  expect(call.audio.position()).toBeNull();
  const dropping = call.run(600);
  expect(lastSound(dropping) / 48).toBeLessThanOrEqual(5);
  for (const samples of [before, pausing, resumed, dropping])
    expect(steepest(samples)).toBeLessThan(NO_CLICK);
  expect(call.onReplyPlayed).not.toHaveBeenCalled();

  call.audio.play("c", reply(100));
  call.audio.finish("c");
  call.run(200);
  expect(call.onReplyPlayed.mock.calls).toEqual([["c"]]);
});

it("notices a voice over steady noise within 40 ms, is sure within 200, and hears its end", async () => {
  using call = await openCall();
  const room = noise(0.03);
  call.run(3_000, room);
  expect(call.onSpeech).not.toHaveBeenCalled();
  const speech = voice(0.2);
  call.run(40, (seconds) => speech(seconds) + room());
  expect(call.speech()).toEqual(["sound"]);
  call.run(160, (seconds) => speech(seconds) + room());
  expect(call.speech()).toEqual(["sound", "started"]);
  expect(call.onSpeech.mock.lastCall?.[1]).toBeGreaterThan(1);
  call.run(1_000, (seconds) => speech(seconds) + room());
  expect(call.onSpeech).toHaveBeenCalledTimes(2);
  call.run(400, room);
  expect(call.speech()).toEqual(["sound", "started", "stopped"]);
  // Of a key press only the click is loud.
  call.run(15, noise(0.5));
  call.run(500, room);
  expect(call.onSpeech).toHaveBeenCalledTimes(3);
  // A fan that starts up becomes part of the room.
  call.run(10_000, noise(0.15));
  call.onSpeech.mockClear();
  call.run(3_000, noise(0.15));
  expect(call.onSpeech).not.toHaveBeenCalled();
});

it("ignores what leaks from the speaker, but not a voice over it", async () => {
  using call = await openCall({ outputLatency: 0.03 });
  call.audio.play("a", reply(20_000, voice(0.5)));
  call.run(3_000, (_, output) => output * 0.08);
  expect(call.onSpeech).not.toHaveBeenCalled();
  const speech = voice(0.3);
  call.run(200, (seconds, output) => output * 0.08 + speech(seconds));
  expect(call.speech()).toEqual(["sound", "started"]);
});

it.each([
  { what: "a cough", loudMs: [120], gapMs: 0, isVoice: false },
  { what: "typing", loudMs: [30, 30, 30, 30, 30, 30, 30, 30], gapMs: 110, isVoice: false },
  { what: "a word with a gap in it", loudMs: [110, 100], gapMs: 60, isVoice: true },
])("takes $what for a voice: $isVoice", async ({ loudMs, gapMs, isVoice }) => {
  using call = await openCall();
  call.audio.play("a", reply(20_000));
  const loud = isVoice ? voice(0.3) : noise(0.5);
  for (const ms of loudMs) {
    call.run(ms, loud);
    call.run(gapMs);
  }
  call.run(400);
  expect(new Set(call.speech())).toEqual(
    new Set(isVoice ? ["sound", "started", "stopped"] : ["sound", "stopped"]),
  );
});

it.each([
  ["on its way", 60],
  ["in a chunk that is not full", 0],
])(
  "lets nothing out of a muted moment that is still %s when the user unmutes",
  async (_, delayMs) => {
    using call = await openCall({ delayMs });
    const speech = tone(400, 0.5);
    let isMuted = false;
    const heard: boolean[] = [];
    call.onMicrophone.mockImplementation((pcm) => {
      if (!isMuted) heard.push(new Int16Array(pcm.buffer).some((sample) => Math.abs(sample) > 200));
    });
    const mute = (muted: boolean) => {
      isMuted = muted;
      call.audio.setMicrophoneMuted(muted);
    };
    call.run(1_000, speech);
    expect(heard).toContain(true);
    mute(true);
    call.run(109, speech);
    mute(false);
    heard.length = 0;
    // What was said meanwhile is still on its way, and nothing is said after it.
    call.run(200);
    expect(heard).not.toContain(true);
    call.run(300, speech);
    expect(heard).toContain(true);
  },
);

it("turns a reply down without a click, and back up once the sound is over", async () => {
  using call = await openCall();
  call.onSpeech.mockImplementation((event) => call.audio.setLowered(event !== "stopped"));
  call.audio.play("a", reply(20_000));
  const full = loudest(call.run(200));
  const bang = noise(0.5);
  const during = call.run(100, bang);
  // Within 40 ms of the sound.
  expect(loudest(during.subarray(45 * 48))).toBeCloseTo(full * 0.2, 1);
  const after = call.run(400);
  // Within 200 ms of its end.
  expect(loudest(after.subarray(190 * 48, 200 * 48))).toBeCloseTo(full, 1);
  for (const samples of [during, after]) expect(steepest(samples)).toBeLessThan(NO_CLICK);
  expect(call.audio.position()?.playedMs).toBeCloseTo(700, -1);
});

it("falls silent at once when muted, plays on, and then hears a normal voice", async () => {
  using call = await openCall();
  const quiet = voice(0.04);
  call.audio.play("a", reply(20_000, voice(0.5)));
  call.run(500, quiet);
  expect(call.onSpeech).not.toHaveBeenCalled();
  call.audio.setMuted(true);
  expect(lastSound(call.run(200)) / 48).toBeLessThanOrEqual(5);
  call.run(300, quiet);
  expect(call.speech()).toEqual(["sound", "started"]);
  expect(call.audio.position()?.playedMs).toBeCloseTo(1_000, -1);
  call.audio.setMuted(false);
  expect(lastSound(call.run(48))).toBeGreaterThan(0);
});

it.each([0.15, 0.2])("learns a leak of %d from being turned down for it once", async (share) => {
  using call = await openCall({ outputLatency: 0.03, delayMs: 5 });
  call.onSpeech.mockImplementation((event) => {
    call.audio.setLowered(event !== "stopped");
    if (event !== "sound") call.audio.setPaused(event === "started");
  });
  call.audio.play("a", reply(20_000, voice(0.5)));
  // From the speaker back into the microphone.
  const line = new Float32Array(0.04 * 48_000);
  let at = 0;
  const leak = (_: number, output: number) => {
    at = (at + 1) % line.length;
    const late = line[at]!;
    line[at] = output;
    return late * share;
  };
  call.run(5_000, leak);
  expect(call.speech()).toEqual(["sound", "stopped"]);
  const speech = voice(0.3);
  call.run(200, (seconds, output) => leak(seconds, output) + speech(seconds));
  expect(call.onSpeech).toHaveBeenLastCalledWith("started", expect.any(Number));
});

const loudest = (samples: Float32Array) =>
  samples.reduce((most, sample) => Math.max(most, Math.abs(sample)), 0);

it("keeps each reply to itself", async () => {
  using call = await openCall();
  const silent = (ms: number) => reply(ms, () => 0);
  // Ends at its loudest.
  call.audio.play(
    "a",
    reply(100, () => 0.5),
  );
  call.audio.finish("a");
  call.audio.play("b", silent(100));
  call.audio.finish("b");
  const both = call.run(220);
  expect(loudest(both.subarray(101 * 48))).toBe(0);

  call.audio.play("c", reply(300));
  call.run(100);
  call.audio.drop(["c"]);
  call.audio.play("d", silent(100));
  const after = call.run(100);
  expect(loudest(after.subarray(6 * 48))).toBe(0);
});

it("plays a very short reply whole", async () => {
  using call = await openCall();
  call.audio.play(
    "a",
    reply(2, () => 0.5),
  );
  call.audio.finish("a");
  const heard = call.run(20);
  expect(lastSound(heard) / 48).toBeGreaterThan(1.5);
  expect(loudest(heard.subarray(0, 48))).toBeGreaterThan(0.05);
});

it("reports a reply as played only once it was heard, while latency changes and messages are late", async () => {
  using call = await openCall({ outputLatency: 0.01, delayMs: 30 });
  call.audio.play("a", reply(200));
  call.audio.finish("a");
  call.audio.play("b", reply(400));
  call.run(100);
  call.context.outputLatency = 0.12;
  let playedAt = -1;
  let ms = 100;
  call.run(400, undefined, () => {
    ms += QUANTUM / 48;
    const named = call.audio.position()?.replyId;
    if (playedAt < 0 && call.onReplyPlayed.mock.calls.length > 0) playedAt = ms;
    expect(named).toBe(playedAt < 0 ? "a" : "b");
  });
  // Sent at 0, there at 30, over at 230, and heard at 350.
  expect(playedAt).toBeGreaterThanOrEqual(350);
  expect(playedAt).toBeLessThan(355);
});

it.each(["position", "suspension"])(
  "completes a reply that was heard before the next microphone chunk, at a %s",
  async (event) => {
    using call = await openCall({ outputLatency: 0.1 });
    call.audio.play("a", reply(205));
    call.audio.finish("a");
    call.audio.play("b", reply(400));
    // The end of the first is heard at 305 ms, and the chunks come at 300 and 320.
    call.run(307);
    expect(call.onReplyPlayed).not.toHaveBeenCalled();
    if (event === "position") expect(call.audio.position()?.replyId).toBe("b");
    else call.context.become("suspended");
    expect(call.onReplyPlayed.mock.calls).toEqual([["a"]]);
  },
);

it("does not wait again for a reply that had already been heard when it was finished", async () => {
  using call = await openCall({ outputLatency: 0.1 });
  call.audio.play("a", reply(60));
  call.run(300);
  call.audio.finish("a");
  call.run(25);
  expect(call.onReplyPlayed.mock.calls).toEqual([["a"]]);
});

it("never claims more than has played, however late the worklet's messages are", async () => {
  using call = await openCall();
  call.audio.play("a", reply(60));
  call.run(10);
  call.link.delayMs = 300;
  let most = 0;
  let previous = 0;
  call.run(800, undefined, () => {
    const { playedMs } = call.audio.position()!;
    expect(playedMs).toBeGreaterThanOrEqual(previous);
    previous = playedMs;
    most = Math.max(most, playedMs);
  });
  expect(most).toBeLessThanOrEqual(60);
  expect(most).toBeGreaterThan(55);
});

it.each([1, 2, 5])("still hears a clear voice over a reply after %i short words", async (words) => {
  using call = await openCall({ outputLatency: 0.03 });
  call.onSpeech.mockImplementation((event) => {
    if (event !== "sound") call.audio.setPaused(event === "started");
  });
  const vowel = tone(200, 0.1);
  const yes = tone(200, 0.8);
  call.audio.play("a", reply(5_000, voice(0.5)));
  call.run(1_000);
  for (let word = 0; word < words; word++) {
    call.run(200, yes);
    call.run(600);
  }
  expect(call.onSpeech).toHaveBeenCalledTimes(3 * words);
  // Without a gap that would let the noise level fall.
  call.run(250, vowel);
  expect(call.speech().slice(3 * words)).toEqual(["sound", "started"]);
});

it("counts no reply as sounding while the audio is suspended", async () => {
  using call = await openCall();
  call.audio.play("a", reply(500));
  call.run(100);
  expect(call.onSounding.mock.calls).toEqual([["a"]]);
  call.context.become("suspended");
  expect(call.onSounding).toHaveBeenLastCalledWith(null);
  call.context.become("running");
  expect(call.onSounding).toHaveBeenLastCalledWith("a");
});

it("ends open speech when the audio is suspended, and hears the next after it", async () => {
  using call = await openCall({ delayMs: 10 });
  const speech = voice(0.3);
  call.run(250, speech);
  expect(call.speech()).toEqual(["sound", "started"]);
  call.context.become("suspended");
  expect(call.speech()).toEqual(["sound", "started", "stopped"]);
  call.context.become("running");
  call.run(250, speech);
  expect(call.speech().slice(3)).toEqual(["sound", "started"]);
  call.run(400);
  expect(call.onSpeech).toHaveBeenCalledTimes(6);

  call.context.become("closed");
  expect(call.onFailed).toHaveBeenCalledOnce();
});
