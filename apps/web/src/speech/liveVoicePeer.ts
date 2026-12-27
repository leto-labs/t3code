import type { LiveVoicePeerEvents } from "@t3tools/client-runtime/live-voice";

const ICE_GATHERING_LIMIT_MS = 2_500;
const RECONNECT_WINDOW_MS = 10_000;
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
export function createLiveVoicePeer(events: LiveVoicePeerEvents) {
  const connection = new RTCPeerConnection({
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
  });
  const audio = new Audio();
  audio.autoplay = true;
  const pending: string[] = [];
  let channel = connection.createDataChannel("oai-events");
  let remote: MediaStream | null = null;
  let held = false;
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

  const playLive = () => {
    audio.muted = held;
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
      audio.muted = true;
    },
    resume: () => {
      held = false;
      playLive();
    },
    close: () => {
      held = true;
      window.clearTimeout(reconnectTimer);
      connection.close();
      audio.pause();
      audio.srcObject = null;
    },
  };
}
