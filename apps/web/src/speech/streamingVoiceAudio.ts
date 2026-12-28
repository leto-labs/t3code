import type {
  StreamingVoiceAudioCommand,
  StreamingVoiceAudioReport,
} from "./streamingVoiceWorklet";
import workletUrl from "./streamingVoiceWorklet.ts?worker&url";

export interface StreamingVoiceAudioEvents {
  /** 16 kHz mono little-endian PCM16, at most one second. */
  readonly onMicrophone: (pcm: Uint8Array) => void;
  /** The user's voice, detected on this device. */
  readonly onSpeech: (event: "started" | "stopped") => void;
  /** All audio of a reply has been heard. Never called for a dropped reply. */
  readonly onReplyPlayed: (replyId: string) => void;
}

export interface StreamingVoiceAudio {
  /** Queues 24 kHz mono little-endian PCM16. Replies play in the order they were first queued. */
  readonly play: (replyId: string, pcm: Uint8Array) => void;
  /** No more audio follows for this reply. */
  readonly finish: (replyId: string) => void;
  /** Silences or resumes playback at once, keeping what is queued. */
  readonly setPaused: (paused: boolean) => void;
  /** The reply being heard and how much of it was, or null when nothing is queued or playing. */
  readonly position: () => { readonly replyId: string; readonly playedMs: number } | null;
  /** Drops these replies' audio, playing or queued. */
  readonly drop: (replyIds: ReadonlyArray<string>) => void;
  readonly close: () => void;
}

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

/** Frames count samples of the context, like `currentTime` does in seconds. */
interface QueuedReply {
  /** When it sounded, each time with how much of it had before, and `until` once it fell silent. */
  readonly soundings: { readonly from: number; readonly rendered: number; until?: number }[];
  /** Where its audio ended. It is over once that has been heard. */
  endedAt?: number;
}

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
  /** Replies queued and not heard to the end, in order. */
  const replies = new Map<string, QueuedReply>();
  /** Finished or dropped, so whatever still arrives for them is late. */
  const ended = new Set<string>();
  /** Half of a sample that a chunk ended with. */
  const halves = new Map<string, number>();
  let heardFrame = 0;
  /** How far the worklet is known to have rendered. */
  let renderedFrame = 0;
  let sentLatency = 0;
  let speaking = false;
  /** Counts the times the detector had to begin anew. Reports from before are void. */
  let epoch = 0;

  /** Seconds from rendering a sample until it is heard. */
  const latency = () => context.outputLatency || context.baseLatency || 0;
  const heardUntil = () => {
    // The latency is an estimate that varies, but nothing is unheard again.
    heardFrame = Math.max(heardFrame, (context.currentTime - latency()) * context.sampleRate);
    return heardFrame;
  };

  const post = (command: StreamingVoiceAudioCommand, transfer: Transferable[] = []) => {
    if (closed) return;
    if (node === undefined) waiting.push({ command, transfer });
    else node.port.postMessage(command, transfer);
  };

  const queue = (replyId: string) => {
    if (!replies.has(replyId)) replies.set(replyId, { soundings: [] });
  };

  const hearSpeech = (event: "started" | "stopped") => {
    if (speaking === (event === "started")) return;
    speaking = event === "started";
    events.onSpeech(event);
  };

  /**
   * Completes the replies heard by now. Microphone chunks run it for what is still on its way to
   * the speaker, which needs no timer and goes on in the background.
   */
  const settle = () => {
    const seconds = latency();
    if (Math.abs(seconds - sentLatency) >= LATENCY_STEP_SECONDS) {
      sentLatency = seconds;
      post({ type: "latency", latency: seconds });
    }
    while (!closed) {
      const [first] = replies;
      if (first?.[1].endedAt === undefined || first[1].endedAt > heardUntil()) return;
      replies.delete(first[0]);
      events.onReplyPlayed(first[0]);
    }
  };

  const onReport = ({ data }: MessageEvent<StreamingVoiceAudioReport>) => {
    if (closed) return;
    if (data.type === "microphone") {
      renderedFrame = data.frame;
      events.onMicrophone(data.pcm);
      settle();
    } else if (data.type === "speech") {
      if (data.epoch === epoch) hearSpeech(data.event);
    } else {
      const reply = replies.get(data.replyId);
      if (reply === undefined) return;
      if (data.type === "sounding")
        reply.soundings.push({ from: data.frame, rendered: data.rendered });
      else if (data.type === "ended") {
        reply.endedAt = data.frame;
        settle();
      } else {
        const last = reply.soundings.at(-1);
        if (last !== undefined) last.until = data.frame;
      }
    }
  };

  const GESTURES = ["pointerup", "keydown"] as const;
  const resume = () => void context.resume().catch(() => undefined);
  const stopWaitingForGesture = () => {
    for (const gesture of GESTURES) document.removeEventListener(gesture, resume, true);
  };
  // A phone call or a change of device can also suspend it later.
  const onState = () => {
    stopWaitingForGesture();
    if (closed || context.state === "running") return;
    if (context.state === "closed") return fail(new Error("Voice audio closed unexpectedly."));
    // No more audio comes to end what the user was saying.
    epoch += 1;
    post({ type: "listen-anew", epoch });
    hearSpeech("stopped");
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
    replies.clear();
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
      if (closed || ended.has(replyId) || pcm.length === 0) return;
      queue(replyId);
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
      if (closed || ended.has(replyId)) return;
      queue(replyId);
      ended.add(replyId);
      halves.delete(replyId);
      post({ type: "finish", replyId });
    },
    setPaused: (paused) => post({ type: "pause", paused }),
    position: () => {
      settle();
      const [current] = replies;
      if (current === undefined) return null;
      const [replyId, { soundings }] = current;
      const heard = heardUntil();
      const sounding = soundings.findLast(({ from }) => from <= heard);
      if (sounding === undefined) return { replyId, playedMs: 0 };
      const { from, rendered, until = Math.max(from, renderedFrame) } = sounding;
      const samples = Math.round(rendered + Math.min(heard, until) - from);
      return { replyId, playedMs: Math.floor((samples * 1_000) / context.sampleRate) };
    },
    drop: (replyIds) => {
      for (const replyId of replyIds) {
        ended.add(replyId);
        replies.delete(replyId);
        halves.delete(replyId);
      }
      post({ type: "drop", replyIds: [...replyIds] });
    },
    close,
  };
}
