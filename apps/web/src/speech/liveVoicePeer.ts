import type { LiveVoicePeerEvents } from "@t3tools/client-runtime/live-voice";

const ICE_GATHERING_LIMIT_MS = 2_500;
const RECONNECT_WINDOW_MS = 10_000;
/** For everything one call has recorded and not played yet. */
const HOLD_BUFFER_LIMIT_BYTES = 8 * 1024 * 1024;
const HOLD_RECORDING_SLICE_MS = 500;
const RECORDER_STOP_LIMIT_MS = 2_000;
const SPEECH_CHECK_INTERVAL_MS = 100;
const REMOTE_SPEECH_LEVEL = 0.02;
/** A pause this long is left out of the recording. Shorter ones are how people talk. */
const SPEECH_GAP_MS = 1_000;

/** Samples a stream's loudness (0–1) until the returned function runs. */
export function sampleLevel(
  stream: MediaStream,
  intervalMs: number,
  onSample: (level: number) => void,
): () => void {
  if (typeof AudioContext === "undefined") return () => undefined;
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.fftSize = 1024;
  context.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  const interval = window.setInterval(() => {
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const sample of samples) sum += sample ** 2;
    onSample(Math.sqrt(sum / samples.length));
  }, intervalMs);
  return () => {
    window.clearInterval(interval);
    void context.close();
  };
}

/** Resolves on `event`, on an error or at the limit, because recorders can fail without a word. */
async function settled(
  target: EventTarget,
  event: string,
  limitMs: number,
  begin: () => void,
): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = window.setTimeout(resolve, limitMs);
  const listeners = new AbortController();
  for (const type of [event, "error"])
    target.addEventListener(type, () => resolve(), { signal: listeners.signal });
  try {
    begin();
    await promise;
  } catch {
    // It never started, so it has nothing more to give.
  } finally {
    window.clearTimeout(timer);
    listeners.abort();
  }
}

function pickRecordingType(): string | undefined {
  return ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/webm"].find(
    (type) =>
      typeof MediaRecorder.isTypeSupported === "function" && MediaRecorder.isTypeSupported(type),
  );
}

/** What the other side says on hold, without the silence around it. */
class HoldRecording {
  readonly chunks: Blob[] = [];
  private bytes = 0;
  /** Takes nothing more. A recording cannot be decoded past a missing chunk. */
  private closed = false;
  private heardMs = 0;
  private hearingSince: number | null = null;
  private lastSpokeAt = 0;
  private finishing: Promise<void> | null = null;
  private readonly recorder: MediaRecorder;
  private readonly budget: { bytes: number };

  /** `budget` is what all of the call's recordings may still take together. */
  constructor(remote: MediaStream, budget: { bytes: number }) {
    this.budget = budget;
    const mimeType = pickRecordingType();
    this.recorder = mimeType ? new MediaRecorder(remote, { mimeType }) : new MediaRecorder(remote);
    this.recorder.addEventListener("dataavailable", ({ data }) => {
      if (this.closed || data.size === 0) return;
      if (data.size > budget.bytes) {
        this.closed = true;
        void this.finish();
        return;
      }
      budget.bytes -= data.size;
      this.bytes += data.size;
      this.chunks.push(data);
    });
    this.recorder.start(HOLD_RECORDING_SLICE_MS);
    this.recorder.pause();
  }

  get isEmpty(): boolean {
    return this.heardMs === 0 && this.hearingSince === null;
  }

  hear(speaking: boolean): void {
    const now = performance.now();
    if (speaking) this.lastSpokeAt = now;
    if (speaking && this.recorder.state === "paused") {
      this.recorder.resume();
      this.hearingSince = now;
    } else if (this.recorder.state === "recording" && now - this.lastSpokeAt > SPEECH_GAP_MS) {
      this.recorder.pause();
      this.heardMs += now - this.hearingSince!;
      this.hearingSince = null;
    }
  }

  /** Resolves once the last chunk is in. */
  finish(): Promise<void> {
    return (this.finishing ??= settled(this.recorder, "stop", RECORDER_STOP_LIMIT_MS, () =>
      this.recorder.stop(),
    ));
  }

  /** Gives its space back. */
  discard(): void {
    this.closed = true;
    void this.finish();
    this.budget.bytes += this.bytes;
    this.bytes = 0;
    this.chunks.length = 0;
  }
}

/** The WebRTC side of one call: the provider's audio, its event channel, and hold. */
export function createLiveVoicePeer(events: LiveVoicePeerEvents) {
  const connection = new RTCPeerConnection({
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
  });
  const audio = new Audio();
  audio.autoplay = true;
  /** Plays missed speech beside the live stream, which never stops for it. */
  const player = new Audio();
  const pending: string[] = [];
  let channel = connection.createDataChannel("oai-events");
  let remote: MediaStream | null = null;
  let held = false;
  const budget = { bytes: HOLD_BUFFER_LIMIT_BYTES };
  let recording: HoldRecording | null = null;
  /** Kept until each has played to its end, so a hold meanwhile loses nothing. */
  const missed: HoldRecording[] = [];
  let playingMissed = false;
  /** The missed clip that has `player` now. */
  let playback: { readonly begin: () => void; readonly stop: () => void } | null = null;
  let stopListening: (() => void) | null = null;
  let announced = false;
  let reconnectTimer: number | undefined;

  const flush = () => {
    while (channel.readyState === "open" && pending.length > 0) channel.send(pending.shift()!);
  };
  channel.addEventListener("open", flush);
  connection.addEventListener("datachannel", (event) => {
    if (event.channel.label !== "oai-events") return;
    channel = event.channel;
    channel.addEventListener("open", flush);
    flush();
  });

  const startRecording = (): boolean => {
    if (typeof MediaRecorder === "undefined") return false;
    if (remote === null || recording !== null) return true;
    try {
      recording = new HoldRecording(remote, budget);
      return true;
    } catch {
      return false;
    }
  };

  /** Follows the other side's voice while it is recorded, or would talk over what was missed. */
  const listen = () => {
    if (remote === null || stopListening !== null) return;
    let lastSpokeAt = -Infinity;
    stopListening = sampleLevel(remote, SPEECH_CHECK_INTERVAL_MS, (level) => {
      const speaking = level >= REMOTE_SPEECH_LEVEL;
      const now = performance.now();
      if (speaking) lastSpokeAt = now;
      recording?.hear(speaking);
      if (playback !== null && speaking) player.pause();
      else if (playback !== null && player.paused && now - lastSpokeAt > SPEECH_GAP_MS)
        playback.begin();
      if (!speaking || !held || announced) return;
      announced = true;
      events.onResponseWaiting();
    });
  };
  const stopListeningNow = () => {
    stopListening?.();
    stopListening = null;
  };

  const playLive = () => {
    audio.srcObject = remote;
    audio.muted = held;
    void audio.play().catch(() => undefined);
  };

  /** True once it has played to its end, or cannot play at all. False when it was stopped. */
  const play = async (chunks: ReadonlyArray<Blob>): Promise<boolean> => {
    if (chunks.length === 0) return true;
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const listeners = new AbortController();
    for (const type of ["ended", "error"])
      player.addEventListener(type, () => resolve(true), { signal: listeners.signal });
    const begin = () => {
      player.play().catch((error: unknown) => {
        // Pausing before it has begun also rejects, and it goes on from there later.
        if (!(error instanceof DOMException && error.name === "AbortError")) resolve(true);
      });
    };
    const url = URL.createObjectURL(
      new Blob([...chunks], { type: chunks[0]?.type || "audio/webm" }),
    );
    player.src = url;
    playback = { begin, stop: () => resolve(false) };
    begin();
    const finished = await promise;
    playback = null;
    listeners.abort();
    player.pause();
    player.removeAttribute("src");
    URL.revokeObjectURL(url);
    return finished;
  };

  connection.addEventListener("track", (event) => {
    // Some answers carry no stream ids, so the track arrives without a stream.
    if (event.streams[0] !== undefined) remote = event.streams[0];
    else if (remote === null) remote = new MediaStream([event.track]);
    else remote.addTrack(event.track);
    if (held) {
      startRecording();
      listen();
    }
    playLive();
  });
  connection.addEventListener("connectionstatechange", () => {
    const state = connection.connectionState;
    if (state === "connected") {
      window.clearTimeout(reconnectTimer);
      events.onReconnecting(false);
    } else if (state === "disconnected") {
      events.onReconnecting(true);
      window.clearTimeout(reconnectTimer);
      reconnectTimer = window.setTimeout(events.onFailed, RECONNECT_WINDOW_MS);
    } else if (state === "failed") {
      events.onFailed();
    }
  });

  return {
    addMedia: (stream: MediaStream) => {
      for (const track of stream.getAudioTracks()) connection.addTrack(track, stream);
    },
    createOffer: () => connection.createOffer(),
    setLocalDescription: (offer: { readonly sdp?: string | null | undefined }) =>
      connection.setLocalDescription({ type: "offer", ...(offer.sdp ? { sdp: offer.sdp } : {}) }),
    waitForIceGathering: () =>
      new Promise<void>((resolve) => {
        if (connection.iceGatheringState === "complete") return resolve();
        const done = () => {
          window.clearTimeout(timer);
          connection.removeEventListener("icegatheringstatechange", onChange);
          resolve();
        };
        const onChange = () => {
          if (connection.iceGatheringState === "complete") done();
        };
        // Gathering can stall on some networks; the candidates found so far still work.
        const timer = window.setTimeout(done, ICE_GATHERING_LIMIT_MS);
        connection.addEventListener("icegatheringstatechange", onChange);
      }),
    localDescriptionSdp: () => connection.localDescription?.sdp,
    setRemoteDescription: (answer: { readonly type: "answer"; readonly sdp: string }) =>
      connection.setRemoteDescription(answer),
    sendRealtimeEvent: (message: string) => {
      pending.push(message);
      flush();
    },
    hold: () => {
      held = true;
      announced = false;
      audio.muted = true;
      playback?.stop();
      const recordable = startRecording();
      listen();
      return recordable;
    },
    resume: () => {
      held = false;
      if (recording !== null) {
        void recording.finish();
        if (recording.isEmpty) recording.discard();
        else missed.push(recording);
        recording = null;
      }
      stopListeningNow();
      playLive();
      return missed.length > 0;
    },
    playMissed: async () => {
      if (playingMissed) return;
      playingMissed = true;
      listen();
      for (let next = missed[0]; next !== undefined && !held; next = missed[0]) {
        await next.finish();
        if (held || missed[0] !== next) break;
        if (!(await play(next.chunks))) break;
        if (missed[0] === next) missed.shift();
        next.discard();
      }
      playingMissed = false;
      if (!held) stopListeningNow();
    },
    dismissMissed: () => {
      const dismissed = missed.splice(0);
      playback?.stop();
      for (const left of dismissed) left.discard();
    },
    close: () => {
      held = true;
      window.clearTimeout(reconnectTimer);
      stopListeningNow();
      playback?.stop();
      recording?.discard();
      connection.close();
      for (const element of [audio, player]) {
        element.pause();
        element.srcObject = null;
      }
    },
  };
}
