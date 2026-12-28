import {
  readLiveVoiceMediaEvent,
  type LiveVoicePeerEvents,
} from "@t3tools/client-runtime/live-voice";

const ICE_GATHERING_LIMIT_MS = 2_500;
/** Once one address works from outside, others have this long to join it. */
const ICE_GRACE_MS = 200;
const REFLEXIVE_UDP = / udp .* typ srflx\b/i;
const RECONNECT_WINDOW_MS = 10_000;
const DUCKED_VOLUME = 0.15;

const CHIME_RESUME_LIMIT_MS = 250;

async function playReadyChime(isAudible: () => boolean): Promise<void> {
  if (typeof AudioContext === "undefined") return;
  let context: AudioContext | undefined;
  let timer: number | undefined;
  let playing = false;
  try {
    context = new AudioContext();
    const audio = context;
    await Promise.race([
      audio.resume(),
      new Promise<void>((resolve) => {
        timer = window.setTimeout(resolve, CHIME_RESUME_LIMIT_MS);
      }),
    ]);
    if (audio.state !== "running" || !isAudible()) return;
    for (const [index, frequency] of [587.33, 880].entries()) {
      const start = audio.currentTime + 0.01 + index * 0.1;
      const tone = new OscillatorNode(audio, { frequency });
      const gain = new GainNode(audio, { gain: 0 });
      tone.connect(gain).connect(audio.destination);
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(0.08, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.15);
      if (index === 1)
        tone.addEventListener("ended", () => void audio.close().catch(() => undefined), {
          once: true,
        });
      tone.start(start);
      tone.stop(start + 0.16);
    }
    playing = true;
  } catch {
    // Audio context startup may be blocked by the browser.
  } finally {
    window.clearTimeout(timer);
    if (!playing && context) await context.close().catch(() => undefined);
  }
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
export function createLiveVoicePeer(events: LiveVoicePeerEvents, playReadySound?: () => boolean) {
  const connection = new RTCPeerConnection({
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
  });
  const audio = new Audio();
  audio.autoplay = true;
  const pending: string[] = [];
  let channel = connection.createDataChannel("oai-events");
  let remote: MediaStream | null = null;
  let held = false;
  let playbackPaused = false;
  let connected = false;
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

  const speech: { latestItem?: string | undefined } = {};
  const onMessage = (event: MessageEvent<unknown>) => {
    if (typeof event.data === "string") readLiveVoiceMediaEvent(event.data, events, speech);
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
    audio.muted = held || playbackPaused;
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
        const audible = () =>
          !held && !playbackPaused && connection.connectionState === "connected";
        if (audible() && playReadySound?.()) void playReadyChime(audible);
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
    setPlaybackDuck: (ducked: boolean) => {
      audio.volume = ducked ? DUCKED_VOLUME : 1;
    },
    setPlaybackPaused: (paused: boolean) => {
      if (playbackPaused === paused) return;
      playbackPaused = paused;
      audio.muted = held || paused;
    },
    readPlaybackLevel: async () => {
      if (held || audio.paused || audio.muted || audio.volume === 0 || !remote) return null;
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
      connection.close();
      audio.pause();
      audio.srcObject = null;
    },
  };
}
