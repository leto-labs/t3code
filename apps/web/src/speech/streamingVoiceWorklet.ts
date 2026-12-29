import { PcmResampler, SincFilter } from "./pcmResampler";

export type StreamingVoiceAudioCommand =
  | { readonly type: "play"; readonly replyId: string; readonly pcm: Int16Array<ArrayBuffer> }
  | { readonly type: "finish"; readonly replyId: string }
  | { readonly type: "drop"; readonly replyIds: ReadonlyArray<string> }
  | { readonly type: "pause"; readonly paused: boolean }
  | { readonly type: "mute"; readonly muted: boolean }
  /** How many seconds after it is rendered a sample is heard. */
  | { readonly type: "latency"; readonly latency: number }
  /** Forgets the voice it was hearing. Speech reports carry the `epoch` of the latest one. */
  | { readonly type: "listen-anew"; readonly epoch: number }
  | { readonly type: "close" };

/** Every `frame` counts samples of the context, like `currentTime` does in seconds. */
export type StreamingVoiceAudioReport =
  /** Arrives every 20 ms, so it also tells how far the call has been rendered. */
  | { readonly type: "microphone"; readonly pcm: Uint8Array; readonly frame: number }
  | { readonly type: "speech"; readonly event: "started" | "stopped"; readonly epoch: number }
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

declare const sampleRate: number;
declare const currentFrame: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

const MICROPHONE_CHUNK_SAMPLES = 320; // 20 ms at 16 kHz

/** STREAMING_VOICE_REPLY_SAMPLE_RATE, whose module would bring Effect into the worklet. */
const REPLY_RATE = 24_000;
const REPLY_SAMPLES_PER_MS = REPLY_RATE / 1_000;
/** Long enough for a voice to start or stop without a click. */
const FADE_MS = 5;
const FADE_SAMPLES = FADE_MS * REPLY_SAMPLES_PER_MS;
/**
 * Browsers render up to about 20 ms at once, and audio that arrives meanwhile waits for the next
 * round. The fade needs 5 ms in hand, which leaves 15 ms for uneven delivery. Speech is usually
 * synthesized faster than it plays, so the queue grows from here by itself.
 */
const START_SAMPLES = 40 * REPLY_SAMPLES_PER_MS;
/** Once audio has come late it is likely to again, and one longer gap is better than many. */
const RESTART_SAMPLES = 100 * REPLY_SAMPLES_PER_MS;

interface Reply {
  readonly id: string;
  readonly chunks: Int16Array[];
  /** The next sample: its chunk, and its place there. */
  chunk: number;
  read: number;
  /** Samples not yet taken, and those of silence that bring the last of them out of the filter. */
  left: number;
  tail: number;
  begun: boolean;
  rendered: number;
  /** Where it last fell silent. */
  silentAt: number | undefined;
  needed: number;
  finished: boolean;
  dropped: boolean;
}

/** Measures this often, in frames per second. */
const LEVELS_PER_SECOND = 100;
/** As in the live voice registry: this many loud levels in a row are no click. */
const VOICE_LEVELS = 3;
/** Pauses between words are shorter. */
const QUIET_LEVELS = 30;
/**
 * The registry's levels, without its meter's gain of 4: for a quiet voice, and for one louder than
 * what echo cancellation leaves of a reply.
 */
const VOICE_LEVEL = 0.05 / 4;
const VOICE_OVER_REPLY_LEVEL = 0.15 / 4;
/** Low, as every short "yes" can pass for an echo, and the user must still be able to interrupt. */
const HIGHEST_VOICE_LEVEL = VOICE_OVER_REPLY_LEVEL * 1.5;
/** A voice stands out this far from steady noise. */
const ABOVE_NOISE = 3;
/** How long a room goes on sounding, and capture takes, after the speaker is silent. */
const ECHO_SECONDS = 0.15;
/** Quieter playback leaves no echo that could pass for a voice. */
const AUDIBLE = 0.01;

/** How much of the way to a new value to go each step, to be about there after `seconds`. */
const easing = (seconds: number, stepsPerSecond: number) =>
  1 - Math.exp(-1 / (seconds * stepsPerSecond));

/** The noise level follows the gaps between syllables, not the syllables. */
const QUICKLY = easing(0.05, LEVELS_PER_SECOND);
const SLOWLY = easing(2, LEVELS_PER_SECOND);
/** A voice quieter than the last echo is heard again before long. */
const FORGET = easing(15, LEVELS_PER_SECOND);

class StreamingVoiceProcessor extends AudioWorkletProcessor {
  private closed = false;
  private latency = 0;

  private readonly replies: Reply[] = [];
  private readonly filter = new SincFilter((0.45 * Math.min(REPLY_RATE, sampleRate)) / REPLY_RATE);
  private readonly step = REPLY_RATE / sampleRate;
  private readonly fadeStep = 1_000 / (FADE_MS * sampleRate);
  /** How far the next output lies before the newest sample in the filter. */
  private delay = 0;
  private gain = 0;
  private sounding = false;
  private paused = false;
  private muted = false;
  private volume = 1;
  private audibleAt = -Infinity;
  private renderedTo = 0;

  private readonly resampler = new PcmResampler(sampleRate);
  private pcm = new Int16Array(MICROPHONE_CHUNK_SAMPLES);
  private pcmLength = 0;
  private readonly silence = new Float32Array(128);

  private readonly rumbleEasing = easing(1 / (2 * Math.PI * 100), sampleRate);
  private readonly hissEasing = easing(1 / (2 * Math.PI * 2_000), sampleRate);
  private rumble = 0;
  private voiceBand = 0;
  private energy = 0;
  private measured = 0;
  private noise = VOICE_LEVEL;
  private overReplyLevel = VOICE_OVER_REPLY_LEVEL;
  private epoch = 0;
  private speaking = false;
  private beganOverReply = false;
  private loudLevels = 0;
  private quietLevels = 0;
  private peak = 0;
  private loudAt = 0;

  constructor() {
    super();
    this.port.onmessage = ({ data }: MessageEvent<StreamingVoiceAudioCommand>) => {
      if (data.type === "play") {
        const reply = this.replyOf(data.replyId);
        reply.chunks.push(data.pcm);
        reply.left += data.pcm.length;
      } else if (data.type === "finish") this.replyOf(data.replyId).finished = true;
      else if (data.type === "drop") this.drop(data.replyIds);
      else if (data.type === "pause") this.paused = data.paused;
      else if (data.type === "mute") this.muted = data.muted;
      else if (data.type === "latency") this.latency = data.latency * sampleRate;
      else if (data.type === "listen-anew") this.listenAnew(data.epoch);
      else this.closed = true;
    };
  }

  private report(report: StreamingVoiceAudioReport, transfer: Transferable[] = []) {
    this.port.postMessage(report, transfer);
  }

  private replyOf(id: string): Reply {
    let reply = this.replies.find((queued) => queued.id === id);
    if (reply === undefined) {
      reply = {
        id,
        chunks: [],
        chunk: 0,
        read: 0,
        left: 0,
        tail: SincFilter.DELAY,
        begun: false,
        rendered: 0,
        silentAt: undefined,
        needed: START_SAMPLES,
        finished: false,
        dropped: false,
      };
      this.replies.push(reply);
    }
    return reply;
  }

  private drop(ids: ReadonlyArray<string>) {
    for (let i = this.replies.length - 1; i >= 0; i--) {
      if (!ids.includes(this.replies[i]!.id)) continue;
      // The one that sounds has to fade first.
      if (i === 0 && this.sounding) this.replies[i]!.dropped = true;
      else this.replies.splice(i, 1);
    }
  }

  /** How many samples the filter can still get. */
  private remaining(reply: Reply): number {
    return reply.finished ? reply.left + reply.tail : reply.left;
  }

  private take(reply: Reply): number {
    if (reply.left === 0) {
      reply.tail -= 1;
      return 0;
    }
    reply.left -= 1;
    const chunk = reply.chunks[reply.chunk]!;
    const sample = chunk[reply.read++]! / 32_768;
    if (reply.read < chunk.length) return sample;
    reply.read = 0;
    reply.chunk += 1;
    // Removing them one by one takes too long when there are thousands.
    if (reply.chunk * 2 >= reply.chunks.length) {
      reply.chunks.splice(0, reply.chunk);
      reply.chunk = 0;
    }
    return sample;
  }

  /** Fills the filter, so that the next output is the reply's first sample. */
  private begin(reply: Reply) {
    reply.begun = true;
    this.filter.reset();
    for (let i = 0; i <= SincFilter.DELAY; i++) this.filter.push(this.take(reply));
    this.delay = this.step;
  }

  private render(output: Float32Array) {
    let peak = 0;
    let i = 0;
    while (i < output.length) {
      const reply = this.replies[0];
      if (reply === undefined) break;
      const frame = currentFrame + i;
      if (!this.sounding) {
        if (reply.left === 0 && reply.finished) {
          this.replies.shift();
          // Its end can come long after its audio.
          this.report({ type: "ended", replyId: reply.id, frame: reply.silentAt ?? frame });
          continue;
        }
        if (this.paused) break;
        if (reply.left === 0 || (reply.left < reply.needed && !reply.finished)) break;
        if (!reply.begun) this.begin(reply);
        this.sounding = true;
        this.report({ type: "sounding", replyId: reply.id, frame, rendered: reply.rendered });
      }
      this.delay -= this.step;
      while (this.delay < 0 && this.remaining(reply) > 0) {
        this.filter.push(this.take(reply));
        this.delay += 1;
      }
      // Without more audio the fade ends with the last sample in hand.
      this.gain = Math.min(
        1,
        this.gain + (this.paused || reply.dropped ? -this.fadeStep : this.fadeStep),
        this.remaining(reply) / FADE_SAMPLES,
      );
      if (this.gain <= 0) {
        this.gain = 0;
        this.delay = Math.max(0, this.delay);
        this.sounding = false;
        reply.silentAt = frame;
        this.report({ type: "silent", replyId: reply.id, frame });
        if (reply.dropped) this.replies.shift();
        else if (reply.left === 0) reply.needed = RESTART_SAMPLES;
        continue;
      }
      const volume = this.volume + (this.muted ? -this.fadeStep : this.fadeStep);
      this.volume = Math.min(1, Math.max(0, volume));
      const sample = this.filter.at(this.delay) * this.gain * this.volume;
      output[i++] = sample;
      reply.rendered += 1;
      peak = Math.max(peak, Math.abs(sample));
    }
    this.renderedTo = currentFrame + output.length;
    if (peak >= AUDIBLE) this.audibleAt = this.renderedTo;
  }

  private readonly sendMicrophone = (samples: Float32Array, count: number) => {
    for (let i = 0; i < count; i++) {
      this.pcm[this.pcmLength++] = Math.round(samples[i]! * 32_767);
      if (this.pcmLength < this.pcm.length) continue;
      const pcm = new Uint8Array(this.pcm.buffer);
      this.report({ type: "microphone", pcm, frame: this.renderedTo }, [pcm.buffer]);
      this.pcm = new Int16Array(MICROPHONE_CHUNK_SAMPLES);
      this.pcmLength = 0;
    }
  };

  private measure(microphone: Float32Array) {
    for (let i = 0; i < microphone.length; i++) {
      this.rumble += (microphone[i]! - this.rumble) * this.rumbleEasing;
      this.voiceBand += (microphone[i]! - this.rumble - this.voiceBand) * this.hissEasing;
      this.energy += this.voiceBand * this.voiceBand;
      if (++this.measured < sampleRate / LEVELS_PER_SECOND) continue;
      this.hear(Math.sqrt(this.energy / this.measured), currentFrame + i + 1);
      this.energy = 0;
      this.measured = 0;
    }
  }

  private listenAnew(epoch: number) {
    this.epoch = epoch;
    this.speaking = false;
    this.loudLevels = 0;
    this.quietLevels = 0;
    // The room and the speaker may have changed.
    this.noise = VOICE_LEVEL;
    this.overReplyLevel = VOICE_OVER_REPLY_LEVEL;
  }

  private hear(level: number, frame: number) {
    this.overReplyLevel += (VOICE_OVER_REPLY_LEVEL - this.overReplyLevel) * FORGET;
    // Total silence counts too, as noise suppression leaves it after a voice.
    this.noise += (level - this.noise) * (level < this.noise ? QUICKLY : SLOWLY);
    const echoUntil = this.audibleAt + this.latency + ECHO_SECONDS * sampleRate;
    const overReply = frame <= echoUntil;
    // A voice may trail off, but an echo must not pass for one that goes on.
    const least = overReply ? this.overReplyLevel : VOICE_LEVEL;
    const threshold =
      Math.max(least, this.noise * ABOVE_NOISE) * (this.speaking && !overReply ? 0.5 : 1);
    if (level < threshold) {
      this.loudLevels = 0;
      if (!this.speaking || ++this.quietLevels < QUIET_LEVELS) return;
      this.speaking = false;
      this.report({ type: "speech", event: "stopped", epoch: this.epoch });
      // It ended when the reply did, so it was probably the reply.
      if (this.beganOverReply && !this.sounding && this.loudAt <= echoUntil)
        this.overReplyLevel = Math.min(
          HIGHEST_VOICE_LEVEL,
          Math.max(this.overReplyLevel, this.peak * 1.25),
        );
      return;
    }
    if (this.loudLevels === 0 && !this.speaking) this.peak = 0;
    this.loudLevels += 1;
    this.quietLevels = 0;
    this.loudAt = frame;
    this.peak = Math.max(this.peak, level);
    if (this.speaking || this.loudLevels < VOICE_LEVELS) return;
    this.speaking = true;
    this.beganOverReply = overReply;
    this.report({ type: "speech", event: "started", epoch: this.epoch });
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    if (this.closed) return false;
    this.render(outputs[0]![0]!);
    // Without a live track there is no channel. Silence ends what was being said.
    const microphone = inputs[0]?.[0] ?? this.silence;
    this.measure(microphone);
    this.resampler.pushInto(microphone, this.sendMicrophone);
    return true;
  }
}

registerProcessor("t3-streaming-voice", StreamingVoiceProcessor);
