import type { MessageId } from "@t3tools/contracts/baseSchemas";
import { endsSentence, isLiveVoiceHum, startsMidSentence } from "@t3tools/shared/liveVoiceText";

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
  | { readonly type: "request"; readonly messageId: MessageId | null; readonly text: string }
  /** Codex handed over speech that an earlier request already took. */
  | { readonly type: "repeat" }
  /** Codex handed over a click or a breath, and the user has asked for nothing just before it. */
  | { readonly type: "noise" };

interface Utterance {
  readonly messageId: MessageId | null;
  readonly role: LiveVoiceRole;
  text: string;
  /** The last of the Codex turns it was put together from. */
  lastTurn: string;
  /** When its last word was heard. */
  endedAt: number;
  /** Where its first and its last word come in the order of all that Codex reported. */
  readonly firstEvent: number;
  lastEvent: number;
  /** Begins with words older than a request that came since, so a later sound is not about it. */
  settled: boolean;
  /** A run has it as its prompt, so no row may repeat or extend it. */
  handedOff: boolean;
  /** Never continued: typed messages, earlier calls' speech, and what `beginAnew` ended. */
  closed: boolean;
}

/** One Codex transcript turn that has not finished. */
interface OpenTurn {
  text: string;
  /** How much of the start of `text` a request took, or a row already has. */
  taken: number;
  startedAt: number;
  firstEvent: number;
  lastEvent: number;
  /** How much of the start of `text` was said before the last request, whether it took it or not. */
  settled: number;
  /** What the other side said between this side's previous words and what is not taken. */
  between: string;
}

const other = (role: LiveVoiceRole): LiveVoiceRole => (role === "user" ? "assistant" : "user");

const ONLY_PUNCTUATION = /^[\s\p{P}]*$/u;
/** What Codex writes for other sounds, often cut off as `[sigh`. */
const TAG = /^\s*\[[a-z ]{1,24}\]?\s*$/i;
/** Sounds and words that let the other side go on without answering anything. */
const ACKNOWLEDGMENT =
  /^[\s\p{P}]*(?:(?:m+(?:-?hm+)?|hm+|uh-huh|okay|ok|right|sure|got it|go ahead|i see|all ?right|sorry)[\s\p{P}]*)*$/iu;
/** What someone says before they have said anything. */
const HESITATION = /^[\s\p{P}]*(?:(?:u+[hm]+|e+r+m*|a+h+|so|well|and|but)[\s\p{P}]*)*$/iu;

/** Takes back what was asked just before it: nothing else, or how a longer sentence ends. */
const CANCELS =
  /^[\s\p{P}]*(?:(?:oh|okay|ok|actually|sorry|wait|no|nope|nah|stop|cancel|don['’]?t)[\s\p{P}]*)+(?:(?:do|stop)[\s\p{P}]+(?:it|that)[\s\p{P}]*)?$|(?:^|[\s\p{P}])(?:never ?mind|forget (?:it|that|about (?:it|that))|cancel (?:it|that)|scratch that|leave it|not now)(?:[\s\p{P}]+(?:please|then|thanks|for now))?[\s\p{P}]*$/iu;

/** Whether the user asks for something, rather than only makes a sound or agrees. */
const asks = (text: string): boolean =>
  !isNoise("user", text) && !ACKNOWLEDGMENT.test(text) && !HESITATION.test(text);

/** From the user, "uh-huh" can be the answer to a question. From the call it only means go on. */
const isNoise = (role: LiveVoiceRole, text: string): boolean =>
  ONLY_PUNCTUATION.test(text) || TAG.test(text) || (role === "assistant" && isLiveVoiceHum(text));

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

/**
 * What `text` says after exactly the words of `start`, or null when it does not begin with them. It
 * is always shorter than `text`.
 */
function addedTo(text: string, start: string): string | null {
  const wanted = lettersOf(start);
  if (wanted === "") return null;
  let letters = "";
  for (let index = 0; index < text.length && letters.length < wanted.length; index += 1) {
    letters += lettersOf(text[index]!);
    if (letters.length < wanted.length) continue;
    const rest = text.slice(index + 1);
    // "Run tests.ts" names a file, and does not add "ts" to "Run tests".
    if (letters !== wanted || !/^\p{P}*(?:\s|$)/u.test(rest)) return null;
    const added = fromFirstWord(rest);
    return lettersOf(added) === "" ? "" : added;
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
/** A sound handed over this soon after a request nobody took is about that request. */
const NOISE_REQUEST_MS = 20_000;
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
  private readonly open: Record<LiveVoiceRole, OpenTurn | null> = { user: null, assistant: null };
  private readonly lastSpokeAt: Record<LiveVoiceRole, number> = { user: 0, assistant: 0 };
  /** The last word of the user's finished turns that were more than a noise. */
  private lastAskedAt = 0;
  /** What the other side has said since each side's last word. */
  private readonly since: Record<LiveVoiceRole, string> = { user: "", assistant: "" };
  /** Whether the call has begun and finished a reply since the user's last word. */
  private replied = false;
  /** Oldest first. */
  private utterances: Array<Utterance> = [];
  private answers: Array<{ readonly text: string; at: number; heard: boolean }> = [];
  /** The last request, as Codex named it and as the thread was asked. */
  private lastRequest: {
    readonly input: string;
    readonly text: string;
    readonly at: number;
    readonly event: number;
    /** Made on the thread the call has left, whose agent has it. This one's does not. */
    readonly elsewhere?: true;
  } | null = null;
  /** Orders what Codex reports. Its times can go back, and say less than which came first. */
  private events = 0;
  /** Words that requests took before their transcript arrived, oldest first. */
  private untranscribed: ReadonlyArray<{ readonly text: string; readonly at: number }> = [];

  constructor(nextMessageId: () => MessageId) {
    this.nextMessageId = nextMessageId;
  }

  /**
   * Part of a turn. Codex can finish a turn long after the call replied to it. Returns the row to
   * save when these words come after such a reply, so they are never taken for the same request.
   */
  hear(role: LiveVoiceRole, delta: string, at: number): LiveVoiceRow | null {
    const turn = this.open[role];
    const event = (this.events += 1);
    let answered: LiveVoiceRow | null = null;
    if (turn === null)
      this.open[role] = {
        text: delta,
        taken: 0,
        startedAt: at,
        firstEvent: event,
        lastEvent: event,
        settled: 0,
        between: this.since[role],
      };
    else {
      if (role === "user" && this.hasReply(at)) {
        answered = this.say(role, this.withoutLateRequest(turn.text.slice(turn.taken), at), turn);
        turn.taken = turn.text.length;
        turn.startedAt = at;
        turn.firstEvent = event;
        turn.between = this.since.user;
      }
      turn.text += delta;
      turn.lastEvent = event;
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
    if (role === "user" && !isNoise(role, final)) this.lastAskedAt = this.lastSpokeAt.user;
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
        lastEvent: turn.lastEvent,
        settled: Math.max(0, turn.settled - end),
        ...(turn.taken >= end
          ? { startedAt: turn.startedAt, firstEvent: turn.firstEvent, between: turn.between }
          : { startedAt: this.lastSpokeAt[role], firstEvent: turn.lastEvent, between: "" }),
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
    const next = new LiveVoiceTranscript(this.nextMessageId);
    next.events = this.events;
    for (const role of ["user", "assistant"] as const) {
      const turn = this.open[role];
      if (turn !== null) next.open[role] = { ...turn, taken: turn.text.length };
      next.lastSpokeAt[role] = this.lastSpokeAt[role];
    }
    const rows = this.end(at);
    next.lastAskedAt = this.lastAskedAt;
    next.lastRequest = this.lastRequest && { ...this.lastRequest, elsewhere: true };
    next.untranscribed = this.untranscribed;
    return { rows, next };
  }

  /** The next reply of the call is about something else, however its words go on from the last one. */
  beginAnew(): void {
    const last = this.utterances.findLast(({ role }) => role === "assistant");
    if (last !== undefined) last.closed = true;
  }

  /** Speech or typing with a row of its own that a request may turn out to be about. */
  remember(messageId: MessageId, text: string, at: number, handedOff = false): void {
    const event = (this.events += 1);
    this.add({
      messageId,
      role: "user",
      text,
      endedAt: at,
      firstEvent: event,
      lastEvent: event,
      closed: true,
      handedOff,
    });
    if (handedOff) this.lastRequest = { input: text, text, at, event };
  }

  /** An answer the call was given to say, which the thread already shows. */
  willReadBack(text: string, at: number): void {
    this.answers = [...this.answers.slice(1 - KEPT_ANSWERS), { text, at, heard: false }];
  }

  /** Finds what a handoff is about and marks it as taken. */
  request(input: string, at: number): LiveVoiceRequest {
    const last = this.lastRequest;
    const turn = this.open.user;
    // A sound names nothing, so it is neither part of what was said nor the last sound again.
    if (isNoise("user", input)) return this.requestBefore(input, at);
    const unsaid = turn === null ? "" : turn.text.slice(turn.taken);
    const pending = this.withoutLateRequest(unsaid, at);
    if (turn !== null) turn.taken += unsaid.length - pending.length;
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
          this.add({
            messageId: this.nextMessageId(),
            role: "user",
            text,
            endedAt: at,
            firstEvent: turn.firstEvent,
            lastEvent: turn.lastEvent,
          });
        return this.handOff(utterance, whole, input, at);
      }
    }
    if (last !== null && at - last.at <= REPEAT_WINDOW_MS) {
      // Said again since then, it is a new request, whatever its words.
      const again = this.utterances.findLast(
        (utterance) =>
          utterance.role === "user" &&
          !utterance.handedOff &&
          !utterance.closed &&
          utterance.lastEvent > last.event &&
          this.isAbout(utterance, input, at, "end"),
      );
      if (again !== undefined) return this.handOff(again, again.text, input, at);
      const added =
        (isNoise("user", last.input) ? null : addedTo(input, last.input)) ??
        addedTo(input, last.text);
      if (added === "") return { type: "repeat" };
      if (added !== null && last.elsewhere !== true) {
        // The thread has the beginning already, so only what Codex added is asked now.
        const request = this.request(added, at);
        if (request.type === "request")
          this.lastRequest = { input, text: request.text, at, event: this.events };
        return request;
      }
    }
    const said = this.utterances.findLast(
      (utterance) =>
        utterance.role === "user" &&
        !utterance.handedOff &&
        this.isAbout(utterance, input, at, utterance.closed ? "whole" : "end"),
    );
    if (said !== undefined) return this.handOff(said, said.text, input, at);
    this.expectTranscript(input, at);
    const reply = this.open.assistant;
    // Nothing tells when it was said. A new reply that is going on can only be the answer to it.
    const event = reply === null || startsMidSentence(reply.text) ? this.events : reply.firstEvent;
    return this.handOff(
      this.add({
        messageId: null,
        role: "user",
        text: input,
        endedAt: at,
        firstEvent: event,
        lastEvent: event,
        closed: true,
      }),
      input,
      input,
      at,
    );
  }

  /**
   * What a sound that Codex handed over stands for: what the user has just asked in vain. Only the
   * last thing they asked counts. Anything before a request or a "never mind" is settled, whether
   * its turn has finished or not.
   */
  private requestBefore(input: string, at: number): LiveVoiceRequest {
    const turn = this.open.user;
    if (turn !== null) {
      const from = Math.max(turn.taken, turn.settled);
      const pending = turn.text.slice(from);
      // Words around a request in one turn cannot be told apart later, so none of them is used.
      if (asks(turn.text.slice(turn.taken, from))) return { type: "noise" };
      if (asks(pending))
        return CANCELS.test(pending) ||
          this.isSettled(this.continued("user", pending, turn) ?? undefined)
          ? { type: "noise" }
          : this.request(pending.trim(), at);
    }
    const said = this.utterances.findLast(({ role, text }) => role === "user" && asks(text));
    return said === undefined ||
      said.closed ||
      said.handedOff ||
      this.isSettled(said) ||
      at - said.endedAt > NOISE_REQUEST_MS ||
      CANCELS.test(said.lastTurn)
      ? { type: "noise" }
      : this.handOff(said, said.text, input, at);
  }

  /** Whether any of it was said before the last request. */
  private isSettled(said: Utterance | undefined): boolean {
    return said !== undefined && (said.settled || said.lastEvent <= (this.lastRequest?.event ?? 0));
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

  /** When the user last said something, rather than made a noise. */
  private askedAt(): number {
    const turn = this.open.user;
    return turn === null || isNoise("user", turn.text) ? this.lastAskedAt : this.lastSpokeAt.user;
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
    this.lastRequest = { input, text, at, event: (this.events += 1) };
    if (this.open.user !== null) this.open.user.settled = this.open.user.text.length;
    return { type: "request", messageId: utterance.messageId, text };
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
    const previous = this.continued(role, text, turn);
    const settled = asks(turn.text.slice(turn.taken, turn.settled));
    if (previous === null) {
      const messageId = this.nextMessageId();
      const begun = fromFirstWord(text);
      const { firstEvent, lastEvent } = turn;
      this.add({ messageId, role, text: begun, endedAt, firstEvent, lastEvent, settled });
      return { messageId, role, text: begun };
    }
    previous.settled = settled || this.isSettled(previous);
    previous.text = joinSpeech(previous.text, text);
    previous.lastTurn = text;
    previous.endedAt = endedAt;
    previous.lastEvent = turn.lastEvent;
    return previous.messageId === null
      ? null
      : { messageId: previous.messageId, role, text: previous.text };
  }

  /** The utterance that `text` goes on with, if it does. Never one the other side answered. */
  private continued(
    role: LiveVoiceRole,
    text: string,
    { between, firstEvent, startedAt }: OpenTurn,
  ): Utterance | null {
    const previous = this.utterances.findLast((utterance) => utterance.role === role);
    if (previous === undefined || previous.closed || previous.handedOff) return null;
    if (startedAt - previous.endedAt > CARRY_ON_MS) return null;
    // What the user says becomes a prompt, so two of their requests must not run into one.
    if (role === "user") return ACKNOWLEDGMENT.test(between) ? previous : null;
    // `between` misses a request that the call was still talking over.
    const asked = this.utterances.some((utterance) => {
      if (
        utterance.role !== "user" ||
        utterance.firstEvent < previous.firstEvent ||
        utterance.firstEvent > firstEvent
      )
        return false;
      const count = wordsOf(utterance.text).length;
      return (
        utterance.handedOff ||
        count > INTERJECTION_WORDS ||
        // Codex may hand it over only later. A sentence that goes on was no answer to it.
        (count > 1 && asks(utterance.text) && !startsMidSentence(text))
      );
    });
    if (asked) return null;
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
    utterance: Pick<
      Utterance,
      "messageId" | "role" | "text" | "endedAt" | "firstEvent" | "lastEvent"
    > &
      Partial<Pick<Utterance, "closed" | "handedOff" | "settled">>,
  ): Utterance {
    const added = {
      closed: false,
      handedOff: false,
      settled: false,
      lastTurn: utterance.text,
      ...utterance,
    };
    this.utterances = [...this.utterances.slice(1 - KEPT_UTTERANCES), added];
    return added;
  }
}
