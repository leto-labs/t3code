import type {
  StreamingVoiceAudio,
  StreamingVoiceAudioEvents,
} from "@t3tools/client-runtime/live-voice-streaming";
import {
  LOWERED_VOLUME,
  type StreamingReplyReport,
  StreamingReplyTracker,
  StreamingVoiceDetector,
} from "@t3tools/client-runtime/live-voice-streaming-audio";
import {
  STREAMING_VOICE_MIC_SAMPLE_RATE,
  STREAMING_VOICE_REPLY_SAMPLE_RATE,
} from "@t3tools/contracts/streamingVoice";

type NativeReport =
  | StreamingReplyReport
  /** The frame heard now, and the last one loud enough to leave an echo. */
  | {
      readonly type: "microphone";
      readonly pcm: Uint8Array;
      readonly heard: number;
      readonly audible: number;
      readonly isSounding: boolean;
    };

/** StreamingVoiceAudio.kt, which app binaries from before it lack. */
export interface NativeStreamingAudio {
  addListener(
    event: "onStreamingAudio",
    listener: (report: NativeReport) => void,
  ): { remove(): void };
  startStreaming(callId: string): Promise<void>;
  playReply(replyId: string, pcm: Uint8Array): void;
  finishReply(replyId: string): void;
  dropReplies(replyIds: ReadonlyArray<string>): void;
  setRepliesPaused(paused: boolean): void;
  setRepliesMuted(muted: boolean): void;
  /** Newer than the rest, and only for a mute that came from the notification. */
  confirmRepliesMute?(): void;
  /** Newer than the rest. Without it, a short noise changes nothing. */
  setRepliesVolume?(volume: number): void;
  /** As new. Without it, the app does not offer to mute the microphone. */
  setMicrophoneSilent?(isSilent: boolean): void;
  getHeardFrame(): number;
}

/** The audio of the native call `callId`, which releases the microphone and speaker when it ends. */
export async function openStreamingAudio(
  native: NativeStreamingAudio,
  callId: string,
  events: StreamingVoiceAudioEvents,
  onLevel: (level: number) => void,
): Promise<StreamingVoiceAudio> {
  const detector = new StreamingVoiceDetector(STREAMING_VOICE_MIC_SAMPLE_RATE);
  const replies = new StreamingReplyTracker(events, {
    sampleRate: STREAMING_VOICE_REPLY_SAMPLE_RATE,
    // Never beyond what has been rendered.
    heardFrame: () => native.getHeardFrame(),
    renderedFrame: () => Infinity,
    isRunning: () => true,
  });
  const subscription = native.addListener("onStreamingAudio", (report) => {
    if (report.type !== "microphone") return replies.report(report);
    events.onMicrophone(report.pcm);
    const samples = new Int16Array(report.pcm.buffer, report.pcm.byteOffset, report.pcm.length / 2);
    const speech = detector.hear(
      samples,
      32_768,
      report.heard / STREAMING_VOICE_REPLY_SAMPLE_RATE -
        samples.length / STREAMING_VOICE_MIC_SAMPLE_RATE,
      report.audible / STREAMING_VOICE_REPLY_SAMPLE_RATE,
      report.isSounding,
    );
    onLevel(detector.level);
    if (speech !== undefined) events.onSpeech(speech, detector.loudness);
    replies.settle();
  });
  const close = () => {
    subscription.remove();
    replies.close();
  };
  try {
    await native.startStreaming(callId);
  } catch (error) {
    close();
    throw error;
  }
  return {
    play: (replyId, pcm) => {
      if (!replies.accepts(replyId)) return;
      replies.queue(replyId, (pcm.length * 1_000) / (STREAMING_VOICE_REPLY_SAMPLE_RATE * 2));
      native.playReply(replyId, pcm);
    },
    finish: (replyId) => {
      if (!replies.accepts(replyId)) return;
      replies.finish(replyId);
      native.finishReply(replyId);
    },
    setPaused: (paused) => native.setRepliesPaused(paused),
    setMuted: (muted) => native.setRepliesMuted(muted),
    setMicrophoneMuted: (muted) => native.setMicrophoneSilent?.(muted),
    setLowered: (lowered) => native.setRepliesVolume?.(lowered ? LOWERED_VOLUME : 1),
    position: () => replies.position(),
    drop: (replyIds) => {
      native.dropReplies(replyIds);
      replies.drop(replyIds);
    },
    close,
  };
}
