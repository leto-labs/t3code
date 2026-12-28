import {
  LiveVoiceReplyCancel,
  readLiveVoiceMediaEvent,
  type LiveVoiceMediaState,
  type LiveVoicePeerEvents,
} from "@t3tools/client-runtime/live-voice";

const ICE_GATHERING_LIMIT_MS = 2_500;
/** Once one address works from outside, others have this long to join it. */
const ICE_GRACE_MS = 200;
const REFLEXIVE_UDP = / udp .* typ srflx\b/i;
const RECONNECT_WINDOW_MS = 10_000;

/** Audio hardware can take a while to start, and a late chime still says that the call is on. */
const CHIME_RESUME_LIMIT_MS = 2_000;
/** Longer than any call takes to connect, so a call that never does leaves no audio running. */
const CHIME_UNUSED_MS = 60_000;

/** The sound of a call that has just connected. It plays at most once. */
export interface ConnectedChime {
  readonly play: (isAudible: () => boolean) => Promise<void>;
  readonly close: () => void;
}

/**
 * Has to run inside the click that starts the call: browsers let only that start audio, and by the
 * time the call connects the click is long over.
 */
export function prepareConnectedChime(): ConnectedChime | undefined {
  if (typeof AudioContext === "undefined") return undefined;
  let audio: AudioContext;
  try {
    audio = new AudioContext();
  } catch (error) {
    console.warn("Live voice has no sound for a connected call.", error);
    return undefined;
  }
  const resumed = audio.resume().catch(() => undefined);
  let closed = false;
  const close = () => {
    window.clearTimeout(unused);
    if (closed) return;
    closed = true;
    void audio.close().catch(() => undefined);
  };
  const unused = window.setTimeout(close, CHIME_UNUSED_MS);
  return {
    play: async (isAudible) => {
      if (!closed && !(await playConnectedChime(audio, resumed, isAudible, close))) close();
    },
    close,
  };
}

/** Whether it plays. `onEnded` runs only then. */
async function playConnectedChime(
  audio: AudioContext,
  resumed: Promise<void>,
  isAudible: () => boolean,
  onEnded: () => void,
): Promise<boolean> {
  let timer: number | undefined;
  await Promise.race([
    resumed,
    new Promise<void>((resolve) => {
      timer = window.setTimeout(resolve, CHIME_RESUME_LIMIT_MS);
    }),
  ]);
  window.clearTimeout(timer);
  if (audio.state !== "running") {
    console.warn("The browser kept the sound of a connected call silent.", { state: audio.state });
    return false;
  }
  if (!isAudible()) {
    console.debug("The call was not audible when it connected, so it made no sound.");
    return false;
  }
  for (const [index, frequency] of [587.33, 880].entries()) {
    const start = audio.currentTime + 0.01 + index * 0.1;
    const tone = new OscillatorNode(audio, { frequency });
    const gain = new GainNode(audio, { gain: 0 });
    tone.connect(gain).connect(audio.destination);
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(0.08, start + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.001, start + 0.15);
    if (index === 1) tone.addEventListener("ended", onEnded, { once: true });
    tone.start(start);
    tone.stop(start + 0.16);
  }
  return true;
}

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

/** The WebRTC side of one call: the provider's audio, its event channel, and hold. */
export function createLiveVoicePeer(
  events: LiveVoicePeerEvents,
  /** The chime that the click which got this microphone prepared. */
  chimeFor?: (stream: MediaStream) => ConnectedChime | undefined,
) {
  const connection = new RTCPeerConnection({
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
  });
  const audio = new Audio();
  audio.autoplay = true;
  const pending: string[] = [];
  let channel = connection.createDataChannel("oai-events");
  let remote: MediaStream | null = null;
  let held = false;
  let playbackMuted = false;
  let connected = false;
  let chime: ConnectedChime | undefined;
  const cancel = new LiveVoiceReplyCancel();
  let reconnectTimer: number | undefined;

  const flush = () => {
    while (channel.readyState === "open" && pending.length > 0) channel.send(pending.shift()!);
  };
  const gathered = Promise.withResolvers<void>();
  let gathering = true;
  let graceTimer: number | undefined;
  let limitTimer: number | undefined;
  const finishGathering = () => {
    gathering = false;
    window.clearTimeout(graceTimer);
    window.clearTimeout(limitTimer);
    connection.removeEventListener("icecandidate", onCandidate);
    connection.removeEventListener("icegatheringstatechange", onGathering);
    gathered.resolve();
  };
  const onCandidate = ({ candidate }: RTCPeerConnectionIceEvent) => {
    if (candidate !== null && REFLEXIVE_UDP.test(candidate.candidate))
      graceTimer ??= window.setTimeout(finishGathering, ICE_GRACE_MS);
  };
  const onGathering = () => {
    if (connection.iceGatheringState === "complete") finishGathering();
  };
  connection.addEventListener("icecandidate", onCandidate);
  connection.addEventListener("icegatheringstatechange", onGathering);

  const media: LiveVoiceMediaState = {};
  const onMessage = (event: MessageEvent<unknown>) => {
    if (typeof event.data !== "string") return;
    const frame = readLiveVoiceMediaEvent(event.data, events, media);
    if (frame !== undefined) cancel.hear(frame);
  };
  const listen = () => {
    channel.addEventListener("open", flush);
    channel.addEventListener("message", onMessage);
  };
  listen();
  connection.addEventListener("datachannel", (event) => {
    if (event.channel.label !== "oai-events") return;
    channel.removeEventListener("open", flush);
    channel.removeEventListener("message", onMessage);
    channel = event.channel;
    listen();
    flush();
  });

  const playLive = () => {
    audio.muted = held || playbackMuted;
    void audio.play().catch(() => undefined);
  };

  connection.addEventListener("track", (event) => {
    // Some answers carry no stream ids, so the track arrives without a stream.
    if (event.streams[0] !== undefined) remote = event.streams[0];
    else if (remote === null) remote = new MediaStream([event.track]);
    else remote.addTrack(event.track);
    audio.srcObject = remote;
    playLive();
  });
  connection.addEventListener("connectionstatechange", () => {
    const state = connection.connectionState;
    if (state === "connected") {
      window.clearTimeout(reconnectTimer);
      if (!connected) {
        connected = true;
        void chime?.play(() => !held && connection.connectionState === "connected");
      }
      events.onReconnecting(false);
    } else if (state === "disconnected") {
      events.onReconnecting(true);
      window.clearTimeout(reconnectTimer);
      reconnectTimer = window.setTimeout(events.onFailed, RECONNECT_WINDOW_MS);
    } else if (state === "failed") {
      finishGathering();
      events.onFailed();
    }
  });

  return {
    addMedia: (stream: MediaStream) => {
      chime = chimeFor?.(stream);
      for (const track of stream.getAudioTracks()) connection.addTrack(track, stream);
    },
    createOffer: () => connection.createOffer(),
    setLocalDescription: (offer: { readonly sdp?: string | null | undefined }) =>
      connection.setLocalDescription({ type: "offer", ...(offer.sdp ? { sdp: offer.sdp } : {}) }),
    waitForIceGathering: () => {
      // Without an outside address, as on a local network, the ones found by then still work.
      if (gathering) limitTimer ??= window.setTimeout(finishGathering, ICE_GATHERING_LIMIT_MS);
      return gathered.promise;
    },
    localDescriptionSdp: () => connection.localDescription?.sdp,
    setRemoteDescription: (answer: { readonly type: "answer"; readonly sdp: string }) =>
      connection.setRemoteDescription(answer),
    sendRealtimeEvent: (message: string) => {
      pending.push(message);
      flush();
    },
    cancelReply: () => {
      // Sent later, it would cut off the next reply.
      if (channel.readyState !== "open") return;
      try {
        for (const frame of cancel.frames()) channel.send(frame);
      } catch {
        // The channel closed just now, and the speaker is silent anyway.
      }
    },
    setPlaybackMuted: (muted: boolean) => {
      playbackMuted = muted;
      audio.muted = held || muted;
    },
    readPlaybackLevel: async () => {
      if (held || audio.paused || audio.muted || !remote) return null;
      const stats = await connection.getStats();
      let level: number | null = null;
      stats.forEach((stat) => {
        if (
          stat.type === "inbound-rtp" &&
          (stat.kind ?? stat.mediaType) === "audio" &&
          typeof stat.audioLevel === "number"
        )
          level = Math.max(level ?? 0, stat.audioLevel);
      });
      return level;
    },
    hold: () => {
      held = true;
      audio.muted = true;
    },
    resume: () => {
      held = false;
      playLive();
    },
    close: () => {
      held = true;
      finishGathering();
      window.clearTimeout(reconnectTimer);
      chime?.close();
      connection.close();
      audio.pause();
      audio.srcObject = null;
    },
  };
}
