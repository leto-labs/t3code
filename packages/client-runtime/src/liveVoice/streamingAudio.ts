// No imports at runtime: the web's audio worklet uses the detector.
import type { StreamingVoiceAudio, StreamingVoiceAudioEvents } from "./streamingSession.ts";

/** What an audio engine tells of a reply. Every `frame` counts the samples it has rendered. */
export type StreamingReplyReport =
  /** The reply sounds from `frame` on, continuing after the `rendered` samples it had before. */
  | {
      readonly type: "sounding";
      readonly replyId: string;
      readonly frame: number;
      readonly rendered: number;
    }
  | { readonly type: "silent"; readonly replyId: string; readonly frame: number }
  /** All of it has been rendered, the last of it before `frame`. */
  | { readonly type: "ended"; readonly replyId: string; readonly frame: number };

interface QueuedReply {
  /** How long the audio is that has arrived of it. */
  receivedMs: number;
  /** When it sounded, each time with how much of it had before, and `until` once it fell silent. */
  readonly soundings: { readonly from: number; readonly rendered: number; until?: number }[];
  /** Where its audio ended. It is over once that has been heard. */
  endedAt?: number;
}

/** Tells which reply is heard, and how much of it, from what an audio engine reports. */
export class StreamingReplyTracker {
  /** Replies queued and not heard to the end, in order. */
  private readonly replies = new Map<string, QueuedReply>();
  /** Finished or dropped, so whatever still arrives for them is late. */
  private readonly ended = new Set<string>();
  private heardFrame = 0;
  private soundingReplyId: string | null = null;
  private closed = false;
  private readonly events: Pick<StreamingVoiceAudioEvents, "onSounding" | "onReplyPlayed">;
  private readonly engine: {
    readonly sampleRate: number;
    /** An estimate of the frame being heard, which may go back a little. */
    readonly heardFrame: () => number;
    /** How far the engine is known to have rendered. */
    readonly renderedFrame: () => number;
    readonly isRunning: () => boolean;
  };

  constructor(events: StreamingReplyTracker["events"], engine: StreamingReplyTracker["engine"]) {
    this.events = events;
    this.engine = engine;
  }

  /** Whether audio that arrives for this reply is still to be played. */
  accepts(replyId: string): boolean {
    return !this.closed && !this.ended.has(replyId);
  }

  queue(replyId: string, milliseconds = 0): void {
    const reply = this.replies.get(replyId);
    if (reply === undefined) this.replies.set(replyId, { receivedMs: milliseconds, soundings: [] });
    else reply.receivedMs += milliseconds;
  }

  finish(replyId: string): void {
    this.queue(replyId);
    this.ended.add(replyId);
  }

  report(report: StreamingReplyReport): void {
    const reply = this.replies.get(report.replyId);
    if (reply === undefined) return;
    if (report.type === "sounding")
      reply.soundings.push({ from: report.frame, rendered: report.rendered });
    else if (report.type === "ended") {
      reply.endedAt = report.frame;
      this.settle();
    } else {
      const last = reply.soundings.at(-1);
      if (last !== undefined) last.until = report.frame;
    }
  }

  private heardUntil(): number {
    // Nothing is unheard again.
    this.heardFrame = Math.max(this.heardFrame, this.engine.heardFrame());
    return this.heardFrame;
  }

  private soundingAt(heard: number) {
    return this.replies
      .values()
      .next()
      .value?.soundings.findLast(({ from }) => from <= heard);
  }

  tellSounding(): void {
    if (this.closed) return;
    const heard = this.heardUntil();
    const current = this.soundingAt(heard);
    const isSounding =
      this.engine.isRunning() && current !== undefined && (current.until ?? Infinity) > heard;
    const replyId = isSounding ? this.replies.keys().next().value! : null;
    if (replyId === this.soundingReplyId) return;
    this.soundingReplyId = replyId;
    this.events.onSounding(replyId);
  }

  /**
   * Completes the replies heard by now. Microphone chunks run it for what is still on its way to
   * the speaker, which needs no timer and goes on in the background.
   */
  settle(): void {
    while (!this.closed) {
      const [first] = this.replies;
      if (first?.[1].endedAt === undefined || first[1].endedAt > this.heardUntil()) break;
      this.replies.delete(first[0]);
      // Before it is over, so that a reply right after it leaves no gap.
      this.tellSounding();
      this.events.onReplyPlayed(first[0]);
    }
    this.tellSounding();
  }

  position(): ReturnType<StreamingVoiceAudio["position"]> {
    this.settle();
    const [current] = this.replies;
    if (current === undefined) return null;
    const [replyId, { receivedMs }] = current;
    const heard = this.heardUntil();
    const latest = this.soundingAt(heard);
    if (latest === undefined) return { replyId, playedMs: 0 };
    const { from, rendered, until = Math.max(from, this.engine.renderedFrame()) } = latest;
    const samples = Math.round(rendered + Math.min(heard, until) - from);
    // The report that it fell silent can be late, and silence is none of it.
    const playedMs = Math.min(receivedMs, (samples * 1_000) / this.engine.sampleRate);
    return { replyId, playedMs: Math.floor(playedMs) };
  }

  drop(replyIds: ReadonlyArray<string>): void {
    for (const replyId of replyIds) {
      this.ended.add(replyId);
      this.replies.delete(replyId);
    }
    this.tellSounding();
  }

  close(): void {
    this.closed = true;
    this.replies.clear();
  }
}

/** Of its volume, while something that may be the user sounds over a reply. */
export const LOWERED_VOLUME = 0.2;

/** Measures this often, in frames per second. */
const LEVELS_PER_SECOND = 100;
/** This many loud levels in a row are no click. */
const SOUND_LEVELS = 3;
/** A cough or a chair has seldom as many, and one word of someone who means to be heard has. */
const VOICE_LEVELS = 15;
/** The gap that a consonant leaves in a word is shorter, and pauses between words are. */
const SOUND_GAP_LEVELS = 8;
const QUIET_LEVELS = 30;
/** How long a voice has been over by the time the detector says so. */
export const VOICE_END_MS = (QUIET_LEVELS * 1_000) / LEVELS_PER_SECOND;
/**
 * The registry's levels, without its meter's gain of 4: for a quiet voice, and for one louder than
 * what echo cancellation leaves of a reply.
 */
const VOICE_LEVEL = 0.05 / 4;
const VOICE_OVER_REPLY_LEVEL = 0.15 / 4;
/** Low, as every short "yes" can pass for an echo, and the user must still be able to interrupt. */
const HIGHEST_VOICE_LEVEL = VOICE_OVER_REPLY_LEVEL * 1.5;
/** For what ends as soon as the reply is turned down, which would otherwise go on and on. */
const HIGHEST_SOUND_LEVEL = VOICE_OVER_REPLY_LEVEL * 2;
/** A voice stands out this far from steady noise. */
const ABOVE_NOISE = 3;
/** How long a room goes on sounding, and capture takes, after the speaker is silent. */
const ECHO_SECONDS = 0.15;

/** How much of the way to a new value to go each step, to be about there after `seconds`. */
const easing = (seconds: number, stepsPerSecond: number) =>
  1 - Math.exp(-1 / (seconds * stepsPerSecond));

/** The noise level follows the gaps between syllables, not the syllables. */
const QUICKLY = easing(0.05, LEVELS_PER_SECOND);
const SLOWLY = easing(2, LEVELS_PER_SECOND);
/** A voice quieter than the last echo is heard again before long. */
const FORGET = easing(15, LEVELS_PER_SECOND);

/** Something loud began, it has lasted like a voice does, and either of them is over. */
type StreamingVoiceSpeech = Parameters<StreamingVoiceAudioEvents["onSpeech"]>[0];

/** Tells the user's voice from noise, and from what echo cancellation leaves of a reply. */
export class StreamingVoiceDetector {
  /** How loud the microphone last was, 0 to 1. */
  level = 0;
  /** How many times louder than the least that counts the latest sound has been. */
  loudness = 0;
  private readonly sampleRate: number;
  private readonly rumbleEasing: number;
  private readonly hissEasing: number;
  private rumble = 0;
  private voiceBand = 0;
  private energy = 0;
  private measured = 0;
  private noise = VOICE_LEVEL;
  private overReplyLevel = VOICE_OVER_REPLY_LEVEL;
  private hearing: "nothing" | "sound" | "voice" = "nothing";
  private beganOverReply = false;
  private loudLevels = 0;
  private quietLevels = 0;
  private peak = 0;
  private loudAt = 0;

  constructor(sampleRate: number) {
    this.sampleRate = sampleRate;
    this.rumbleEasing = easing(1 / (2 * Math.PI * 100), sampleRate);
    this.hissEasing = easing(1 / (2 * Math.PI * 2_000), sampleRate);
  }

  /**
   * Listens to at most 100 ms, too short for more than one change. `fullScale` is the value of the
   * loudest sample. They begin at `from` seconds, on the clock that also says until when the last
   * sound of a reply that could leave an echo is heard.
   */
  hear(
    microphone: Float32Array | Int16Array,
    fullScale: number,
    from: number,
    audibleUntil: number,
    isReplySounding: boolean,
  ): StreamingVoiceSpeech | undefined {
    let event: StreamingVoiceSpeech | undefined;
    for (let i = 0; i < microphone.length; i++) {
      const sample = microphone[i]! / fullScale;
      this.rumble += (sample - this.rumble) * this.rumbleEasing;
      this.voiceBand += (sample - this.rumble - this.voiceBand) * this.hissEasing;
      this.energy += this.voiceBand * this.voiceBand;
      if (++this.measured < this.sampleRate / LEVELS_PER_SECOND) continue;
      this.level = Math.sqrt(this.energy / this.measured);
      const at = from + (i + 1) / this.sampleRate;
      event = this.judge(at, audibleUntil + ECHO_SECONDS, isReplySounding) ?? event;
      this.energy = 0;
      this.measured = 0;
    }
    return event;
  }

  /** Forgets the voice it was hearing. The room and the speaker may have changed. */
  listenAnew(): void {
    this.hearing = "nothing";
    this.loudLevels = 0;
    this.quietLevels = 0;
    this.noise = VOICE_LEVEL;
    this.overReplyLevel = VOICE_OVER_REPLY_LEVEL;
  }

  private judge(
    at: number,
    echoUntil: number,
    isReplySounding: boolean,
  ): StreamingVoiceSpeech | undefined {
    const { level } = this;
    this.overReplyLevel += (VOICE_OVER_REPLY_LEVEL - this.overReplyLevel) * FORGET;
    // Total silence counts too, as noise suppression leaves it after a voice.
    this.noise += (level - this.noise) * (level < this.noise ? QUICKLY : SLOWLY);
    const overReply = at <= echoUntil;
    // A voice may trail off, but an echo must not pass for one that goes on. While a sound over a
    // reply may still be a voice, the reply is turned down, and so is its echo.
    const isEased = this.hearing === "sound" || (this.hearing === "voice" && !overReply);
    const least = !overReply
      ? VOICE_LEVEL * (isEased ? 0.5 : 1)
      : isEased
        ? VOICE_OVER_REPLY_LEVEL
        : this.overReplyLevel;
    const threshold = Math.max(least, this.noise * ABOVE_NOISE * (isEased ? 0.5 : 1));
    if (level < threshold) {
      if (this.hearing === "nothing") {
        this.loudLevels = 0;
        return undefined;
      }
      const isVoice = this.hearing === "voice";
      if (++this.quietLevels < (isVoice ? QUIET_LEVELS : SOUND_GAP_LEVELS)) return undefined;
      this.hearing = "nothing";
      this.loudLevels = 0;
      // A sound this short, or a voice that ended when the reply did, was probably the reply.
      if (this.beganOverReply && (!isVoice || !isReplySounding) && this.loudAt <= echoUntil)
        this.overReplyLevel = Math.min(
          Math.max(this.overReplyLevel, isVoice ? HIGHEST_VOICE_LEVEL : HIGHEST_SOUND_LEVEL),
          Math.max(this.overReplyLevel, this.peak * 1.25),
        );
      return "stopped";
    }
    if (this.loudLevels === 0) this.peak = 0;
    this.loudLevels += 1;
    this.quietLevels = 0;
    this.loudAt = at;
    this.peak = Math.max(this.peak, level);
    if (this.hearing === "nothing" && this.loudLevels >= SOUND_LEVELS) {
      this.hearing = "sound";
      this.beganOverReply = overReply;
      return "sound";
    }
    if (this.hearing !== "sound" || this.loudLevels < VOICE_LEVELS) return undefined;
    this.hearing = "voice";
    this.loudness = this.peak / threshold;
    return "started";
  }
}
