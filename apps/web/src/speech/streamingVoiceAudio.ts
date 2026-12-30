import type {
  StreamingVoiceAudio,
  StreamingVoiceAudioEvents,
} from "@t3tools/client-runtime/live-voice-streaming";
import { StreamingReplyTracker } from "@t3tools/client-runtime/live-voice-streaming-audio";
import { STREAMING_VOICE_REPLY_SAMPLE_RATE } from "@t3tools/contracts/streamingVoice";

import type {
  StreamingVoiceAudioCommand,
  StreamingVoiceAudioReport,
} from "./streamingVoiceWorklet";
import workletUrl from "./streamingVoiceWorklet.ts?worker&url";

/**
 * What to ask the microphone for. Chromium's plain `true` cancels everything the browser plays on
 * the device, this playback included. Its `"remote-only"` covers WebRTC alone, and its `"all"`
 * holds the microphone back by 170 ms on Windows and macOS.
 *
 * @public
 */
export const STREAMING_VOICE_MICROPHONE = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
} satisfies MediaTrackConstraints;

/** Audio output that a click has allowed, ready for a call. */
export interface StreamingVoiceOutput {
  readonly context: AudioContext;
  readonly loaded: Promise<void>;
  readonly close: () => void;
}

/**
 * Call this inside the click that starts the call, before awaiting the microphone: browsers may
 * let only that start audio. Close it if no call follows.
 */
export function prepareStreamingVoiceOutput(): StreamingVoiceOutput {
  // At the device's own rate: Firefox cancels echo only from audio at the microphone's rate.
  const context = new AudioContext({ latencyHint: "interactive" });
  void context.resume().catch(() => undefined);
  const loaded = context.audioWorklet.addModule(workletUrl);
  void loaded.catch(() => undefined);
  let closed = false;
  return {
    context,
    loaded,
    close: () => {
      if (closed) return;
      closed = true;
      void context.close().catch(() => undefined);
    },
  };
}

const REPLY_BYTES_PER_MS = (STREAMING_VOICE_REPLY_SAMPLE_RATE * 2) / 1_000;
/** A smaller change of latency makes no difference to what counts as an echo. */
const LATENCY_STEP_SECONDS = 0.02;

/**
 * The caller opens and stops the microphone. For a call on hold it disables the tracks and pauses
 * playback. Without `output`, sound may wait for the next click or key press. `onFailed` tells
 * that this call can neither hear nor be heard.
 */
export function createStreamingVoiceAudio(
  microphone: MediaStream,
  events: StreamingVoiceAudioEvents,
  {
    output = prepareStreamingVoiceOutput(),
    onFailed,
  }: { readonly output?: StreamingVoiceOutput; readonly onFailed?: (error: unknown) => void } = {},
): StreamingVoiceAudio {
  const { context } = output;
  let closed = false;
  let source: MediaStreamAudioSourceNode | undefined;
  let node: AudioWorkletNode | undefined;
  let waiting: {
    readonly command: StreamingVoiceAudioCommand;
    readonly transfer: Transferable[];
  }[] = [];
  /** Half of a sample that a chunk ended with. */
  const halves = new Map<string, number>();
  /** How far the worklet is known to have rendered. */
  let renderedFrame = 0;
  let sentLatency = 0;
  let hearing: "nothing" | "sound" | "started" = "nothing";
  /** Counts the times the microphone was heard anew or muted. Reports from before are void. */
  let epoch = 0;
  let isMicrophoneMuted = false;

  /** Seconds from rendering a sample until it is heard. */
  const latency = () => context.outputLatency || context.baseLatency || 0;
  const replies = new StreamingReplyTracker(events, {
    sampleRate: context.sampleRate,
    heardFrame: () => (context.currentTime - latency()) * context.sampleRate,
    renderedFrame: () => renderedFrame,
    // A suspended context plays nothing, and its worklet cannot say so.
    isRunning: () => context.state === "running",
  });

  const post = (command: StreamingVoiceAudioCommand, transfer: Transferable[] = []) => {
    if (closed) return;
    if (node === undefined) waiting.push({ command, transfer });
    else node.port.postMessage(command, transfer);
  };

  const hearSpeech: StreamingVoiceAudioEvents["onSpeech"] = (event, loudness) => {
    const next = event === "stopped" ? "nothing" : event;
    if (hearing === next) return;
    hearing = next;
    events.onSpeech(event, loudness);
  };

  const listenAnew = () => {
    epoch += 1;
    post({ type: "listen-anew", epoch, isMuted: isMicrophoneMuted });
    hearSpeech("stopped");
  };

  const settle = () => {
    const seconds = latency();
    if (Math.abs(seconds - sentLatency) >= LATENCY_STEP_SECONDS) {
      sentLatency = seconds;
      post({ type: "latency", latency: seconds });
    }
    replies.settle();
  };

  const onReport = ({ data }: MessageEvent<StreamingVoiceAudioReport>) => {
    if (closed) return;
    if (data.type === "microphone") {
      renderedFrame = data.frame;
      // It can be from a moment that was muted.
      events.onMicrophone(data.epoch === epoch ? data.pcm : new Uint8Array(data.pcm.length));
      settle();
    } else if (data.type === "speech") {
      if (data.epoch === epoch) hearSpeech(data.event, data.loudness);
    } else replies.report(data);
  };

  const GESTURES = ["pointerup", "keydown"] as const;
  const resume = () => void context.resume().catch(() => undefined);
  const stopWaitingForGesture = () => {
    for (const gesture of GESTURES) document.removeEventListener(gesture, resume, true);
  };
  // A phone call or a change of device can also suspend it later.
  const onState = () => {
    stopWaitingForGesture();
    if (closed) return;
    if (context.state === "running") return replies.tellSounding();
    if (context.state === "closed") return fail(new Error("Voice audio closed unexpectedly."));
    // No more audio comes to end what the user was saying.
    listenAnew();
    settle();
    if (closed) return;
    resume();
    for (const gesture of GESTURES) document.addEventListener(gesture, resume, true);
  };

  const close = () => {
    if (closed) return;
    post({ type: "close" });
    closed = true;
    context.removeEventListener("statechange", onState);
    stopWaitingForGesture();
    source?.disconnect();
    node?.disconnect();
    if (node !== undefined) node.port.onmessage = null;
    waiting = [];
    replies.close();
    output.close();
  };
  const fail = (error: unknown) => {
    if (closed) return;
    hearSpeech("stopped");
    close();
    onFailed?.(error);
  };

  context.addEventListener("statechange", onState);
  if (context.state !== "closed") onState();
  void output.loaded
    .then(() => {
      if (closed) return;
      if (context.state === "closed") throw new Error("Voice audio was already closed.");
      const created = new AudioWorkletNode(context, "t3-streaming-voice", {
        channelCount: 1,
        channelCountMode: "explicit",
        outputChannelCount: [1],
      });
      created.port.onmessage = onReport;
      created.onprocessorerror = () => fail(new Error("Voice audio processing failed."));
      node = created;
      source = context.createMediaStreamSource(microphone);
      source.connect(created).connect(context.destination);
      for (const { command, transfer } of waiting) created.port.postMessage(command, transfer);
      waiting = [];
    })
    .catch(fail);

  return {
    play: (replyId, pcm) => {
      if (!replies.accepts(replyId) || pcm.length === 0) return;
      replies.queue(replyId, pcm.length / REPLY_BYTES_PER_MS);
      const half = halves.get(replyId);
      const bytes = new Uint8Array(pcm.length + (half === undefined ? 0 : 1));
      if (half !== undefined) bytes[0] = half;
      bytes.set(pcm, half === undefined ? 0 : 1);
      if (bytes.length % 2 === 0) halves.delete(replyId);
      else halves.set(replyId, bytes.at(-1)!);
      if (bytes.length < 2) return;
      const samples = new Int16Array(bytes.buffer, 0, bytes.length >> 1);
      post({ type: "play", replyId, pcm: samples }, [bytes.buffer]);
    },
    finish: (replyId) => {
      if (!replies.accepts(replyId)) return;
      replies.finish(replyId);
      halves.delete(replyId);
      post({ type: "finish", replyId });
    },
    setPaused: (paused) => post({ type: "pause", paused }),
    setMuted: (muted) => post({ type: "mute", muted }),
    setLowered: (lowered) => post({ type: "lower", lowered }),
    setMicrophoneMuted: (muted) => {
      isMicrophoneMuted = muted;
      listenAnew();
    },
    position: () => {
      settle();
      return replies.position();
    },
    drop: (replyIds) => {
      for (const replyId of replyIds) halves.delete(replyId);
      post({ type: "drop", replyIds: [...replyIds] });
      replies.drop(replyIds);
    },
    close,
  };
}
