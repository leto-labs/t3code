/** Codex refuses to add more than 500 tokens to a live call at once. Both limits stay below that. */
export const LIVE_VOICE_TEXT_MAX_BYTES = 1_200;
const MAX_TOKENS = 450;
const BYTES_PER_TOKEN = 2.6;
/** Longer runs without a space are links, paths or encoded data, which split into short tokens. */
const LONGEST_WORD = 24;

/** Reading off a screen across a room: 14 letters a second, as calm speech and subtitles have. */
export const LIVE_VOICE_READING_MS_PER_LETTER = 70;

const utf8 = new TextEncoder();
const PIECES = /[A-Z]?[a-z]+|[A-Z]+|\d{1,3}|\s+|./gsu;

export const normalizeLiveVoiceCommand = (text: string): string =>
  text
    .trim()
    .toLowerCase()
    .replace(/[.!?,…]+$/u, "")
    .trimEnd()
    .replace(/\s+/gu, " ");

/** "Got" can still become "got it", since words are read as they arrive. */
const BACKCHANNEL =
  /^[\s\p{P}]*(?:(?:m+(?:-?hm+)?|hm+|uh+(?:-?huh)?|um+|okay|ok|yeah|yep|right|got(?: it)?)(?=[\s\p{P}]|$)[\s\p{P}]*)*$/iu;
/** What Codex writes for other sounds, often cut off as `[sigh`. */
const SOUND = /^\s*\[[a-z ]{0,24}\]?\s*$/iu;

/** Every beginning of a word, so that `okay` can be known by its first letter. */
const beginningsOf = (word: string): string =>
  Array.from(word).reduceRight((rest, letter) => `${letter}(?:${rest})?`, "");
const BACKCHANNEL_BEGUN = new RegExp(
  `^(?:.*[\\s\\p{P}])?(?:${["mm-hmm", "mhm", "hmm", "uh-huh", "um", "okay", "yeah", "yep", "right", "got it"].map(beginningsOf).join("|")})$`,
  "isu",
);

const HUM = /^[\s\p{P}]*(?:(?:m+(?:-?hm+)?|hm+|uh-huh)[\s\p{P}]*)*$/iu;

/** Whether speech is only the sound of someone who listens. */
export const isLiveVoiceHum = (text: string): boolean => HUM.test(text);

/** Whether someone only shows that they are listening, or has said no word yet. */
export const isLiveVoiceBackchannel = (text: string): boolean =>
  BACKCHANNEL.test(text) || SOUND.test(text);

export const endsSentence = (text: string): boolean => /[.!?…。！？]["'”’)\]]*$/u.test(text.trim());

/**
 * Whether words that still arrive, in pieces of any size, can turn out to say no more than that:
 * "O" can become "Okay" or "Open".
 */
export const mayBeLiveVoiceBackchannel = (text: string): boolean => {
  if (isLiveVoiceBackchannel(text)) return true;
  if (!BACKCHANNEL_BEGUN.test(text)) return false;
  const complete = /^(.*[\s\p{P}])?[\p{L}]+$/su.exec(text)?.[1] ?? "";
  return isLiveVoiceBackchannel(complete) || isLiveVoiceBackchannel(complete.replace(/-$/u, ""));
};

/** Whether speech goes on with a sentence. A voice that was cut off often picks up where it was. */
export const startsMidSentence = (text: string): boolean =>
  /^[\s"'“‘]*[\p{Ll},.;:!?—-]/u.test(text);

function pieceTokens(piece: string): number {
  const code = piece.codePointAt(0)!;
  if (code <= 0x7f) return /^[a-z]/i.test(piece) ? Math.ceil(piece.length / 3) : 1;
  return code > 0xffff ? 3 : code > 0x7ff ? 2.25 : 1;
}

/**
 * A high guess at a text's tokens, since T3 does not ship Codex's vocabulary. Bytes alone read low
 * for code, links and data, and for scripts whose characters each take a token or more.
 */
function estimateTokens(text: string, bytes: number): number {
  let dense = 0;
  for (const [word] of text.matchAll(/\S+|\s+/g)) {
    if (word === " ") continue;
    let tokens = 0;
    for (const [piece] of word.matchAll(PIECES)) tokens += pieceTokens(piece);
    dense += Math.max(tokens, word.length > LONGEST_WORD ? word.length / 1.5 : 0);
  }
  return Math.max(bytes / BYTES_PER_TOKEN, dense);
}

/** Whether Codex takes this text into a live call whole. */
export function fitsLiveVoiceText(text: string): boolean {
  // Every UTF-16 unit takes a byte or more, so a long text never has to be encoded.
  if (text.length > LIVE_VOICE_TEXT_MAX_BYTES) return false;
  const bytes = utf8.encode(text).byteLength;
  return bytes <= LIVE_VOICE_TEXT_MAX_BYTES && estimateTokens(text, bytes) <= MAX_TOKENS;
}

export const LIVE_VOICE_FRAME_MAX_BYTES = 500;

/**
 * Splits text for frames sent straight to the call, which refuses a frame over 500 tokens. A token
 * is at least a byte, so 500 bytes are always safe. Codex splits what it sends itself the same way.
 */
export function splitLiveVoiceText(
  text: string,
  maxBytes = LIVE_VOICE_FRAME_MAX_BYTES,
): ReadonlyArray<string> {
  const pieces: Array<string> = [];
  const buffer = new Uint8Array(maxBytes);
  for (let start = 0; start < text.length;) {
    // Stops before a character that does not fit, so no piece ends inside one.
    const { read } = utf8.encodeInto(text.slice(start), buffer);
    pieces.push(text.slice(start, start + read));
    start += read;
  }
  return pieces;
}
