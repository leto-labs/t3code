import { liveVoicePlaybackCommand } from "@t3tools/shared/liveVoiceText";
import type { MessageId } from "@t3tools/contracts/baseSchemas";

import { isNegation, readsBack, spokenWords, wordsOf } from "./liveVoiceReadback.ts";

export type LiveVoiceRole = "user" | "assistant";

/** A row to save. Saving the same message again replaces its text. */
export interface LiveVoiceRow {
  readonly messageId: MessageId;
  readonly role: LiveVoiceRole;
  readonly text: string;
}

/** What a handoff asks for. `messageId` is null when no speech in this call says it. */
export type LiveVoiceRequest =
  | {
      readonly type: "request";
      readonly messageId: MessageId | null;
      readonly text: string;
      /** How many pauses came before the user said it, however late Codex asks for it. */
      readonly heardIn: number;
    }
  /** Codex handed over speech that an earlier request already took. */
  | { readonly type: "repeat" };

interface Utterance {
  readonly messageId: MessageId | null;
  readonly role: LiveVoiceRole;
  text: string;
  /** The last of the Codex turns it was put together from. */
  lastTurn: string;
  /** When its last word was heard. */
  endedAt: number;
  /** How many pauses came before its last word. */
  heardIn: number;
  /** A run has it as its prompt, so no row may repeat or extend it. */
  handedOff: boolean;
  /** Typed messages and earlier calls' speech are never continued. */
  readonly closed: boolean;
}

/** One Codex transcript turn that has not finished. */
interface OpenTurn {
  text: string;
  /** How much of the start of `text` a request took, or a row already has. */
  taken: number;
  startedAt: number;
  /** What the other side said between this side's previous words and what is not taken. */
  between: string;
  /** How many pauses came before its last word, or null until what was said before it took effect. */
  heardIn: number | null;
  /** How much of `text` came before a request that Codex made ahead of its transcript. */
  beforeRequest: number;
}

const other = (role: LiveVoiceRole): LiveVoiceRole => (role === "user" ? "assistant" : "user");

const ONLY_PUNCTUATION = /^[\s\p{P}]*$/u;
/** What Codex writes for other sounds, often cut off as `[sigh`. */
const TAG = /^\s*\[[a-z ]{1,24}\]?\s*$/i;
/** Sounds and words that let the other side go on without answering anything. */
const ACKNOWLEDGMENT =
  /^[\s\p{P}]*(?:(?:m+(?:-?hm+)?|hm+|uh-huh|okay|ok|right|sure|got it|go ahead|i see|all ?right|sorry)[\s\p{P}]*)*$/iu;
const LISTENING = /^[\s\p{P}]*(?:(?:m+(?:-?hm+)?|hm+|uh-huh)[\s\p{P}]*)*$/iu;

/** From the user, "uh-huh" can be the answer to a question. From the call it only means go on. */
const isNoise = (role: LiveVoiceRole, text: string): boolean =>
  ONLY_PUNCTUATION.test(text) || TAG.test(text) || (role === "assistant" && LISTENING.test(text));

/** Codex splits a word it is unsure of in one place and not in another. */
const lettersOf = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
const isLetter = (character: string): boolean => /[\p{L}\p{N}]/u.test(character);

/**
 * Where the last `wanted` in `text` starts and ends, comparing letters only. A match may begin
 * inside a word, which Codex can clip, but always ends with one.
 */
function find(
  text: string,
  wanted: string,
): { readonly start: number; readonly end: number } | null {
  const letters = lettersOf(wanted);
  if (letters === "") return null;
  const at: Array<number> = [];
  let spoken = "";
  for (let index = 0; index < text.length; index += 1) {
    const letter = lettersOf(text[index]!);
    for (let part = 0; part < letter.length; part += 1) at.push(index);
    spoken += letter;
  }
  for (let from = spoken.lastIndexOf(letters); from >= 0;) {
    const start = at[from]!;
    const end = at[from + letters.length - 1]! + 1;
    const clipped = start > 0 && isLetter(text[start - 1]!);
    // A few letters could be inside any word.
    if ((end === text.length || !isLetter(text[end]!)) && !(clipped && letters.length < 12))
      return { start, end };
    from = from === 0 ? -1 : spoken.lastIndexOf(letters, from - 1);
  }
  return null;
}

const isTail = (text: string, wanted: string): boolean => {
  const found = find(text, wanted);
  return found !== null && lettersOf(text.slice(found.end)) === "";
};

const afterPunctuation = (text: string, end: number): number =>
  end + /^[.,;:!?…]*/.exec(text.slice(end))![0].length;

/** Where `text` goes on after its beginning `start`, which can differ in punctuation. */
function endOfSame(text: string, start: string): number | null {
  const wanted = lettersOf(start);
  if (wanted === "") return 0;
  let letters = "";
  for (let index = 0; index < text.length; index += 1) {
    letters += lettersOf(text[index]!);
    if (letters.length < wanted.length) continue;
    if (!letters.startsWith(wanted)) return null;
    let end = index + 1;
    while (end < text.length && isLetter(text[end]!)) end += 1;
    return afterPunctuation(text, end);
  }
  return null;
}

/** The same, with up to a quarter of the words of `start` corrected. */
function endOfStart(text: string, start: string): number | null {
  const same = endOfSame(text, start);
  if (same !== null) return same;
  const heard = spokenWords(text);
  const wanted = wordsOf(start);
  const agreeing = wanted.filter((word, index) => heard[index]?.word === word).length;
  return heard.length <= wanted.length || agreeing < wanted.length * 0.75
    ? null
    : afterPunctuation(text, heard[wanted.length - 1]!.end);
}

/**
 * Where `text` goes on after what `other` transcribes differently: the beginning that takes the
 * fewest corrected, added and dropped words to become it. Between equals, `likely` or the longest.
 */
function endOfOther(text: string, other: string, likely = 0): number {
  const same = endOfSame(text, other);
  if (same !== null) return same;
  const heard = spokenWords(text);
  let changes = Array.from({ length: heard.length + 1 }, (_, count) => count);
  for (const word of wordsOf(other)) {
    const next = [changes[0]! + 1];
    for (const [index, spoken] of heard.entries())
      next.push(
        Math.min(
          changes[index]! + (spoken.word === word ? 0 : 1),
          changes[index + 1]! + 1,
          next[index]! + 1,
        ),
      );
    changes = next;
  }
  const fewest = Math.min(...changes);
  const taken = heard.filter(({ end }) => end <= likely).length;
  const count = taken > 0 && changes[taken] === fewest ? taken : changes.lastIndexOf(fewest);
  return count === heard.length ? text.length : afterPunctuation(text, heard[count - 1]?.end ?? 0);
}

const joinSpeech = (before: string, after: string): string => {
  const next = after.trim();
  return /^[,.;:!?…]/.test(next) || /[—-]$/.test(before) || /^—/.test(next)
    ? `${before}${next}`
    : `${before} ${next}`;
};

/** What a turn begins with can still belong to the one before it. */
const fromFirstWord = (text: string): string => text.trim().replace(/^[,.;:!?…]+\s*/, "");

const endsSentence = (text: string): boolean => /[.!?…。！？]["'”’)\]]*$/u.test(text.trim());
const startsMidSentence = (text: string): boolean => /^[\s"'“‘]*[\p{Ll},.;:!?—-]/u.test(text);

/** A longer pause ends what someone was saying. */
const CARRY_ON_MS = 8_000;
const INTERJECTION_WORDS = 3;
/**
 * Both sides often talk at once. In recorded calls the user then never paused for this long, nor
 * did the call say this many words in between.
 */
const REPLY_PAUSE_MS = 1_500;
const REPLY_WORDS = 5;

/** Codex asks for work within seconds of the last word, often with only the end of it. */
const CLIPPED_REQUEST_MS = 5_000;
/** Later than that, only the very same words are still about it. */
const SAME_REQUEST_MS = 30_000;
/** Codex sends a request again within seconds. Later, the same words are a new one. */
const REPEAT_WINDOW_MS = 10_000;
/** How long the transcript of a request can take to arrive after it. */
const LATE_TRANSCRIPT_MS = 15_000;

const KEPT_UTTERANCES = 6;
const KEPT_LATE_REQUESTS = 6;
const KEPT_ANSWERS = 3;
/** Reading back starts soon after the call gets an answer, and can pause. */
const READBACK_WINDOW_MS = 90_000;

/**
 * A call's speech with each thing said once, whole, in one place. Codex ends a turn at every
 * interjection, hands over only the end of a request, sometimes twice, and reads answers back.
 */
export class LiveVoiceTranscript {
  private readonly nextMessageId: () => MessageId;
  /** How many times playback has been paused. */
  private readonly pauses: () => number;
  /** Whether the user's last finished turn began before a request that Codex made ahead of it. */
  finishedLate = false;
  private readonly open: Record<LiveVoiceRole, OpenTurn | null> = { user: null, assistant: null };
  private readonly lastSpokeAt: Record<LiveVoiceRole, number> = { user: 0, assistant: 0 };
  /** The last word of the user's finished turns that were more than a playback command. */
  private lastAskedAt = 0;
  /** What the other side has said since each side's last word. */
  private readonly since: Record<LiveVoiceRole, string> = { user: "", assistant: "" };
  /** Whether the call has begun and finished a reply since the user's last word. */
  private replied = false;
  /** Oldest first. */
  private utterances: Array<Utterance> = [];
  private answers: Array<{ readonly text: string; at: number; heard: boolean }> = [];
  private lastRequest: { readonly input: string; readonly at: number } | null = null;
  /** Words that requests took before their transcript arrived, oldest first. */
  private untranscribed: ReadonlyArray<{ readonly text: string; readonly at: number }> = [];

  constructor(nextMessageId: () => MessageId, pauses = () => 0) {
    this.nextMessageId = nextMessageId;
    this.pauses = pauses;
  }

  /**
   * Part of a turn. Codex can finish a turn long after the call replied to it. Returns the row to
   * save when these words come after such a reply, so they are never taken for the same request.
   */
  hear(role: LiveVoiceRole, delta: string, at: number): LiveVoiceRow | null {
    const turn = this.open[role];
    let answered: LiveVoiceRow | null = null;
    if (turn === null)
      this.open[role] = {
        text: delta,
        taken: 0,
        startedAt: at,
        between: this.since[role],
        heardIn: this.pauses(),
        beforeRequest: 0,
      };
    else {
      if (role === "user" && this.hasReply(at)) {
        answered = this.say(role, this.withoutLateRequest(turn.text.slice(turn.taken), at), turn);
        turn.taken = turn.text.length;
        turn.startedAt = at;
        turn.between = this.since.user;
      }
      turn.text += delta;
      if (!ONLY_PUNCTUATION.test(delta)) turn.heardIn = this.pauses();
    }
    if (role === "user") this.replied = false;
    this.lastSpokeAt[role] = at;
    this.since[role] = "";
    this.since[other(role)] += delta;
    return answered;
  }

  /** A whole turn. Returns the row to save, if it says something the thread does not have. */
  finish(role: LiveVoiceRole, final: string, at: number): LiveVoiceRow | null {
    if (this.open[role] === null) this.hear(role, final, at);
    const turn = this.open[role]!;
    turn.heardIn ??= this.pauses();
    if (role === "user") {
      this.finishedLate = turn.beforeRequest > 0;
      if (liveVoicePlaybackCommand(final) === undefined) this.lastAskedAt = this.lastSpokeAt.user;
    }
    this.open[role] = null;
    if (role === "assistant" && turn.startedAt >= this.lastSpokeAt.user) this.replied = true;
    const text = role === "user" && ONLY_PUNCTUATION.test(final) ? turn.text : final;
    // Codex can finish a turn after the next one has begun, and leaves out what the call took back.
    const end =
      role === "assistant" && isTail(turn.text, text)
        ? turn.text.length
        : endOfOther(turn.text, text, turn.taken);
    const next = turn.text.slice(end);
    if (text.trim() !== "" && !ONLY_PUNCTUATION.test(next))
      this.open[role] = {
        text: next,
        taken: Math.max(0, turn.taken - end),
        // Said after what just finished, which may be a Stop that has not taken effect yet.
        heardIn: end > 0 ? null : turn.heardIn,
        beforeRequest: Math.max(0, turn.beforeRequest - end),
        ...(turn.taken >= end
          ? { startedAt: turn.startedAt, between: turn.between }
          : { startedAt: this.lastSpokeAt[role], between: "" }),
      };
    const rest = text.slice(endOfOther(text, turn.text.slice(0, Math.min(turn.taken, end))));
    return this.say(role, role === "user" ? this.withoutLateRequest(rest, at) : rest, turn);
  }

  /** The call is over, so nothing will finish what is still being said. */
  end(at: number): ReadonlyArray<LiveVoiceRow> {
    return (["user", "assistant"] as const).flatMap((role) => {
      const turn = this.open[role];
      const row = turn === null ? null : this.finish(role, turn.text, at);
      return row === null ? [] : [row];
    });
  }

  /**
   * The call goes on in another thread, whose transcript this returns. Each thread keeps what was
   * said while the call was on it: here, what is still being said ends now, and there it goes on
   * after these words. A request made here is still known there, so it is not made or shown twice.
   */
  leave(at: number): {
    readonly rows: ReadonlyArray<LiveVoiceRow>;
    readonly next: LiveVoiceTranscript;
  } {
    const next = new LiveVoiceTranscript(this.nextMessageId, this.pauses);
    for (const role of ["user", "assistant"] as const) {
      const turn = this.open[role];
      if (turn !== null) next.open[role] = { ...turn, taken: turn.text.length };
      next.lastSpokeAt[role] = this.lastSpokeAt[role];
    }
    const rows = this.end(at);
    next.lastAskedAt = this.lastAskedAt;
    next.lastRequest = this.lastRequest;
    next.untranscribed = this.untranscribed;
    return { rows, next };
  }

  /** Speech or typing with a row of its own that a request may turn out to be about. */
  remember(
    messageId: MessageId,
    text: string,
    at: number,
    handedOff = false,
    heardIn = this.pauses(),
  ): void {
    this.add({ messageId, role: "user", text, endedAt: at, heardIn, closed: true, handedOff });
    if (handedOff) this.lastRequest = { input: text, at };
  }

  /** An answer the call was given to say, which the thread already shows. */
  willReadBack(text: string, at: number): void {
    this.answers = [...this.answers.slice(1 - KEPT_ANSWERS), { text, at, heard: false }];
  }

  /** Finds what a handoff is about and marks it as taken. */
  request(input: string, at: number): LiveVoiceRequest {
    const last = this.lastRequest;
    const turn = this.open.user;
    const unsaid = turn === null ? "" : turn.text.slice(turn.taken);
    const pending = this.withoutLateRequest(unsaid, at);
    if (turn !== null) turn.taken += unsaid.length - pending.length;
    const heardIn = turn?.heardIn ?? this.pauses();
    if (turn !== null && !isNoise("user", pending)) {
      const previous = this.continued("user", pending, turn);
      const text = previous === null ? fromFirstWord(pending) : joinSpeech(previous.text, pending);
      const endedAt = this.lastSpokeAt.user;
      const heard = this.isAbout({ endedAt, lastTurn: pending, text }, input, at);
      // Codex can ask before the transcript has all of it.
      const missing =
        heard || at - endedAt > CLIPPED_REQUEST_MS ? null : endOfStart(input, pending);
      if (heard || (missing !== null && missing > 0)) {
        turn.taken = turn.text.length;
        if (missing !== null) this.expectTranscript(input.slice(missing), at);
        const whole = heard ? text : previous === null ? input : joinSpeech(previous.text, input);
        const utterance =
          previous ??
          this.add({ messageId: this.nextMessageId(), role: "user", text, endedAt: at, heardIn });
        utterance.heardIn = heardIn;
        return this.handOff(utterance, whole, input, at);
      }
    }
    if (
      last !== null &&
      lettersOf(last.input) === lettersOf(input) &&
      at - last.at <= REPEAT_WINDOW_MS
    )
      return { type: "repeat" };
    const said = this.utterances.findLast(
      (utterance) =>
        utterance.role === "user" &&
        !utterance.handedOff &&
        this.isAbout(utterance, input, at, utterance.closed ? "whole" : "end"),
    );
    if (said !== undefined) return this.handOff(said, said.text, input, at);
    this.expectTranscript(input, at);
    // Transcripts come in order, so words that are still being transcribed were said before this.
    if (turn !== null) turn.beforeRequest = turn.text.replace(/[\s\p{P}]+$/u, "").length;
    return this.handOff(
      this.add({
        messageId: null,
        role: "user",
        text: input,
        endedAt: at,
        heardIn: this.pauses(),
        closed: true,
      }),
      input,
      input,
      at,
    );
  }

  /**
   * Whether a request that names `input` asks for what someone said, however little it names: any
   * part of a turn that is still going, the end of one that is over, or nothing but the whole.
   */
  private isAbout(
    { endedAt, lastTurn, text }: Pick<Utterance, "endedAt" | "lastTurn" | "text">,
    input: string,
    at: number,
    names: "part" | "end" | "whole" = "part",
  ): boolean {
    const wanted = lettersOf(input);
    const age = at - endedAt;
    if (wanted === lettersOf(text) || wanted === lettersOf(lastTurn)) return age <= SAME_REQUEST_MS;
    if (names === "whole" || age > CLIPPED_REQUEST_MS || endedAt < this.askedAt()) return false;
    const found = find(text, input);
    if (found === null || (names === "end" && lettersOf(text.slice(found.end)) !== ""))
      return false;
    // After a reply, "run it" can be a change of mind about "do not run it".
    return (
      !this.hasReply(at) ||
      !wordsOf(text.slice(0, found.start)).some(isNegation) ||
      wordsOf(input).length === 1
    );
  }

  /** When the user last said more than a playback command, which a request is never about. */
  private askedAt(): number {
    const turn = this.open.user;
    return turn === null ||
      ONLY_PUNCTUATION.test(turn.text) ||
      (turn.taken === 0 && liveVoicePlaybackCommand(turn.text) !== undefined)
      ? this.lastAskedAt
      : this.lastSpokeAt.user;
  }

  /** Whether the call has answered the user's last words, not just talked over them. */
  private hasReply(at: number): boolean {
    const reply = this.since.user;
    return (
      !ACKNOWLEDGMENT.test(reply) &&
      (this.replied ||
        at - this.lastSpokeAt.user >= REPLY_PAUSE_MS ||
        wordsOf(reply).length >= REPLY_WORDS)
    );
  }

  private expectTranscript(text: string, at: number): void {
    this.untranscribed = [...this.untranscribed.slice(1 - KEPT_LATE_REQUESTS), { text, at }];
  }

  private handOff(utterance: Utterance, text: string, input: string, at: number): LiveVoiceRequest {
    utterance.text = text;
    utterance.handedOff = true;
    this.lastRequest = { input, at };
    const { heardIn, messageId } = utterance;
    return { type: "request", messageId, text, heardIn };
  }

  /**
   * Leaves out of a user's turn what requests took before the turn arrived. When the turn shows
   * that a request missed words that matter, the thread keeps all of it.
   */
  private withoutLateRequest(text: string, at: number): string {
    let rest = text;
    this.untranscribed = this.untranscribed.flatMap((late) => {
      if (at - late.at > LATE_TRANSCRIPT_MS) return [];
      const found = find(rest, late.text);
      if (found !== null) {
        const missed = wordsOf(rest.slice(0, found.start));
        if (missed.length <= 2 && !missed.some(isNegation)) rest = rest.slice(found.end);
        return [];
      }
      // One word can as well be the start of something new.
      const part = wordsOf(rest).length > 1 ? endOfStart(late.text, rest) : null;
      if (part === null) return [late];
      rest = "";
      return [{ ...late, text: late.text.slice(part) }];
    });
    return rest;
  }

  private say(role: LiveVoiceRole, said: string, turn: OpenTurn): LiveVoiceRow | null {
    const text = said.trim();
    if (isNoise(role, text)) return null;
    if (role === "assistant" && this.isReadback(text, turn.startedAt)) return null;
    if (role === "user" && wordsOf(text).length > INTERJECTION_WORDS)
      this.answers = this.answers.filter((answer) => !answer.heard);
    const endedAt = this.lastSpokeAt[role];
    const heardIn = turn.heardIn ?? this.pauses();
    const previous = this.continued(role, text, turn);
    if (previous === null) {
      const messageId = this.nextMessageId();
      const begun = fromFirstWord(text);
      this.add({ messageId, role, text: begun, endedAt, heardIn });
      return { messageId, role, text: begun };
    }
    previous.text = joinSpeech(previous.text, text);
    previous.lastTurn = text;
    previous.endedAt = endedAt;
    previous.heardIn = heardIn;
    return previous.messageId === null
      ? null
      : { messageId: previous.messageId, role, text: previous.text };
  }

  /** The utterance that `text` goes on with, if it does. Never one the other side answered. */
  private continued(
    role: LiveVoiceRole,
    text: string,
    { between, startedAt }: OpenTurn,
  ): Utterance | null {
    const previous = this.utterances.findLast((utterance) => utterance.role === role);
    if (previous === undefined || previous.closed || previous.handedOff) return null;
    if (startedAt - previous.endedAt > CARRY_ON_MS) return null;
    // What the user says becomes a prompt, so two of their requests must not run into one.
    if (role === "user")
      return !liveVoicePlaybackCommand(previous.text) &&
        !liveVoicePlaybackCommand(text) &&
        ACKNOWLEDGMENT.test(between)
        ? previous
        : null;
    return wordsOf(between).length <= INTERJECTION_WORDS &&
      (startsMidSentence(text) || (!endsSentence(previous.text) && ACKNOWLEDGMENT.test(between)))
      ? previous
      : null;
  }

  private isReadback(text: string, startedAt: number): boolean {
    const answer = this.answers.findLast(
      (candidate) =>
        startedAt - candidate.at <= READBACK_WINDOW_MS && readsBack(text, candidate.text),
    );
    if (answer === undefined) return false;
    answer.heard = true;
    answer.at = this.lastSpokeAt.assistant;
    return true;
  }

  private add(
    utterance: Pick<Utterance, "messageId" | "role" | "text" | "endedAt" | "heardIn"> &
      Partial<Pick<Utterance, "closed" | "handedOff">>,
  ): Utterance {
    const added = { closed: false, handedOff: false, lastTurn: utterance.text, ...utterance };
    this.utterances = [...this.utterances.slice(1 - KEPT_UTTERANCES), added];
    return added;
  }
}
