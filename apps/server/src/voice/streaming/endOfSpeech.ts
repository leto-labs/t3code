const FRAME_MS = 20;
const SAMPLES_PER_FRAME = 16 * FRAME_MS;
const FRAME_BYTES = SAMPLES_PER_FRAME * 2;
const PRE_ROLL_FRAMES = 160 / FRAME_MS;
const ONSET_MS = 120;
const ONSET_WINDOW_MS = 400;
const ONSET_GAP_MS = 100;
const NOISE_WINDOW_FRAMES = 1_000 / FRAME_MS;
const MAX_TURN_MS = 30_000;
const DEFAULT_SILENCE_MS = 500;

function rms(frame: Buffer) {
  let sum = 0;
  let squares = 0;
  for (let offset = 0; offset < FRAME_BYTES; offset += 2) {
    const sample = frame.readInt16LE(offset);
    sum += sample;
    squares += sample * sample;
  }
  // Ignore a constant offset from the microphone.
  return Math.sqrt(Math.max(0, squares / SAMPLES_PER_FRAME - (sum / SAMPLES_PER_FRAME) ** 2));
}

interface Onset {
  frames: Buffer[];
  loudMs: number;
  quietMs: number;
  low: number;
  high: number;
}

interface Audio {
  readonly pcm: Buffer;
  readonly commit: boolean;
}

export function makeEndOfSpeech(endOfTurnSilenceMs = DEFAULT_SILENCE_MS) {
  const requested = Math.round(endOfTurnSilenceMs);
  const silenceMs =
    Number.isSafeInteger(requested) && requested > 0 ? requested : DEFAULT_SILENCE_MS;
  const frame = Buffer.alloc(FRAME_BYTES);
  let filled = 0;
  let noise = 0;
  let noiseBeforeTurn = 0;
  let preRoll: Buffer[] = [];
  let onset: Onset | undefined;
  let turnMs = 0;
  let quietMs = 0;
  const recentLevels: number[] = [];

  const remember = (pcm: Buffer) => {
    preRoll.push(pcm);
    if (preRoll.length > PRE_ROLL_FRAMES) preRoll.shift();
  };

  function* push(input: Uint8Array): Generator<Audio> {
    let outgoing: Buffer[] = [];
    for (let offset = 0; offset < input.byteLength;) {
      const length = Math.min(FRAME_BYTES - filled, input.byteLength - offset);
      frame.set(input.subarray(offset, offset + length), filled);
      offset += length;
      filled += length;
      if (filled < FRAME_BYTES) break;
      filled = 0;
      const level = rms(frame);
      const pcm = Buffer.from(frame);

      if (turnMs > 0) {
        turnMs += FRAME_MS;
        recentLevels.push(level);
        if (recentLevels.length > NOISE_WINDOW_FRAMES) recentLevels.shift();
        if (recentLevels.length === NOISE_WINDOW_FRAMES) noise = Math.min(...recentLevels);
        quietMs = level >= Math.max(32, noise * 1.5) ? 0 : quietMs + FRAME_MS;
        outgoing.push(pcm);
        if (quietMs >= silenceMs || turnMs >= MAX_TURN_MS) {
          // At the hard limit, the recent minimum may still be speech.
          if (quietMs < silenceMs) noise = noiseBeforeTurn;
          turnMs = quietMs = 0;
          recentLevels.length = 0;
          yield { pcm: Buffer.concat(outgoing), commit: true };
          outgoing = [];
        }
        continue;
      }

      const loud = level >= Math.max(64, noise * 2);
      if (!loud) noise += (level - noise) * (level < noise ? 0.2 : 0.1);
      if (!onset && loud) {
        onset = { frames: [], loudMs: 0, quietMs: 0, low: level, high: level };
      }
      if (!onset) {
        remember(pcm);
        continue;
      }
      onset.frames.push(pcm);
      if (loud) {
        onset.loudMs += FRAME_MS;
        onset.quietMs = 0;
        onset.low = Math.min(onset.low, level);
        onset.high = Math.max(onset.high, level);
      } else {
        onset.quietMs += FRAME_MS;
      }
      const elapsed = onset.frames.length * FRAME_MS;
      const varied = onset.high >= onset.low * 1.4;
      if (onset.loudMs >= ONSET_MS && varied) {
        noiseBeforeTurn = noise;
        turnMs = elapsed;
        outgoing.push(...preRoll, ...onset.frames);
        preRoll = [];
        onset = undefined;
      } else if (onset.quietMs >= Math.min(ONSET_GAP_MS, silenceMs) || elapsed >= ONSET_WINDOW_MS) {
        // A step up to a steady sound can look like an onset until we see its envelope.
        if (!varied && onset.quietMs === 0) noise = onset.low;
        for (const buffered of onset.frames) remember(buffered);
        onset = undefined;
      }
    }
    if (outgoing.length) yield { pcm: Buffer.concat(outgoing), commit: false };
  }

  return { push };
}
