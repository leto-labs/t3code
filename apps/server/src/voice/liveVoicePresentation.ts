import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LiveVoiceCue, StageCueStep } from "@t3tools/contracts/liveVoice";
import { endsSentence, isLiveVoiceHum } from "@t3tools/shared/liveVoiceText";
import * as Clock from "effect/Clock";
import type * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { applyStageStep, type StageProgress } from "../stage/stageCue.ts";
import type { StageService } from "../stage/StageService.ts";
import { contentStemsOf, stemsOf } from "./liveVoiceReadback.ts";

/** What ended the wait for a step's words. Only the first three let the next step begin. */
type SpeechEnd = "reply_done" | "reply_quiet" | "timeout" | "speech_refused" | "no_speech";
/** What stopped a presentation before its end. */
export type PresentationStop =
  | "barge_in"
  | "new_request"
  | "held"
  | "thread_switched"
  | "call_ended"
  | "replaced"
  | "stage_changed";

/** What is logged of a step: numbers and fixed names only. */
interface StepRecord {
  readonly stepIndex: number;
  readonly totalSteps: number;
  readonly hasStage: boolean;
  stageApplyMs: number | null;
  cueStepToPaintMs: number | null;
  waitReason: SpeechEnd | PresentationStop | null;
  outcome: "completed" | "stage_failed" | "speech_failed" | "interrupted";
}

/** A step, and whether the call took its words, for the request that asked for it. */
export interface PresentationStep extends LiveVoiceCue {
  readonly accepted?: Deferred.Deferred<boolean> | undefined;
}

/** Steps, and how far the first of them already is on the Stage. */
export interface PreparedSteps {
  steps: ReadonlyArray<PresentationStep>;
  progress: StageProgress;
}

/**
 * Steps to present, and how far that got. The ones before `next` have been said. `progress` is about
 * the Stage alone: a step can be all on it and still have to be said.
 */
export interface PresentationDeck extends PreparedSteps {
  readonly presentationId: string;
  next: number;
  playing: boolean;
  /** The Stage's revision when it last began to play. Arranging it after that stops the deck. */
  stageSince: number;
  /** The `accepted` of every step since it last began to play. None stays open once it stops. */
  owners: Set<Deferred.Deferred<boolean>>;
  stoppedBy?: PresentationStop | undefined;
  fiber?: Fiber.Fiber<void>;
  /** The step going on now. */
  current?: { readonly cueId: string; readonly record: StepRecord };
}

export const stepsLeft = (deck: PresentationDeck | undefined): ReadonlyArray<PresentationStep> =>
  deck?.steps.slice(deck.next) ?? [];

/** What a voice has to be able to do to present. Nothing else here knows which one it is. */
interface PresentationVoice {
  /** Asked before every step. */
  readonly mayGoOn: () => boolean;
  readonly newCueId: Effect.Effect<string>;
  /** Makes what `progress` lacks of a change, unless the user has "taken" the Stage. */
  readonly applyStageStep: (
    stage: StageCueStep,
    progress: StageProgress,
    cueId: string,
  ) => Effect.Effect<"applied" | "failed" | "taken">;
  /** Resolves once the voice has said it, and not when it was told to. */
  readonly speakAndWait: (step: PresentationStep) => Effect.Effect<SpeechEnd>;
  readonly log: (record: StepRecord) => Effect.Effect<void>;
}

/** Plays what is left of a deck. A step that is cut off stays in it, to be said whole later. */
const playDeck = Effect.fn("liveVoicePresentation.playDeck")(function* (
  deck: PresentationDeck,
  voice: PresentationVoice,
) {
  while (deck.playing && deck.next < deck.steps.length && voice.mayGoOn()) {
    const step = deck.steps[deck.next]!;
    const { stage } = step;
    const record: StepRecord = {
      stepIndex: deck.next,
      totalSteps: deck.steps.length,
      hasStage: stage !== undefined,
      stageApplyMs: null,
      cueStepToPaintMs: null,
      waitReason: null,
      outcome: "interrupted",
    };
    const cueId = yield* voice.newCueId;
    deck.current = { cueId, record };
    yield* Effect.gen(function* () {
      let failed = false;
      if (stage !== undefined) {
        const from = yield* Clock.currentTimeMillis;
        const applied = yield* voice.applyStageStep(stage, deck.progress, cueId);
        if (applied === "taken") {
          deck.playing = false;
          deck.stoppedBy = "stage_changed";
          return;
        }
        failed = applied === "failed";
        if (!failed) record.stageApplyMs = (yield* Clock.currentTimeMillis) - from;
      }
      const end = yield* voice.speakAndWait(step);
      record.waitReason = end;
      // Nobody has heard it, so neither it nor what follows may count as said.
      if (end === "speech_refused" || end === "no_speech") {
        record.outcome = "speech_failed";
        deck.playing = false;
        return;
      }
      record.outcome = failed ? "stage_failed" : "completed";
      deck.next += 1;
      deck.progress = { done: 0 };
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          if (record.outcome === "interrupted") record.waitReason = deck.stoppedBy ?? "call_ended";
          return voice.log(record);
        }),
      ),
    );
  }
  deck.playing = false;
});

export const playDeckOnStage = Effect.fn("liveVoicePresentation.playDeckOnStage")(function* (
  stage: StageService["Service"],
  threadId: ThreadId,
  callId: string,
  deck: PresentationDeck,
  voice: Omit<PresentationVoice, "applyStageStep">,
  onStageChange?: (cueId: string, startedAtMs: number, revision: number) => Effect.Effect<void>,
) {
  const play = playDeck(deck, {
    ...voice,
    applyStageStep: Effect.fnUntraced(
      function* (step, progress, cueId) {
        const startedAtMs = yield* Clock.currentTimeMillis;
        const before = yield* stage.get(threadId);
        const applied = yield* applyStageStep(stage, threadId, step, progress, deck.stageSince);
        const after = yield* stage.get(threadId);
        if (applied === "applied" && after.revision > before.revision && onStageChange)
          yield* onStageChange(cueId, startedAtMs, after.revision);
        return applied;
      },
      Effect.catch((error) =>
        Effect.logWarning("A presentation step could not change the Stage.", {
          callId,
          reason: error._tag,
        }).pipe(Effect.as("failed" as const)),
      ),
    ),
  });
  const stageTaken = stage.userChanges(threadId).pipe(
    Stream.runHead,
    Effect.andThen(
      Effect.sync(() => {
        deck.playing = false;
        deck.stoppedBy = "stage_changed";
      }),
    ),
  );
  yield* Effect.raceFirst(play, stageTaken);
});

/** Words of the call as they arrive, and the end of each of its replies. */
export interface HeardReply {
  readonly text: string;
  readonly done: boolean;
}

/** Longer than speech takes, so that a reply whose end never arrives does not hold up the rest. */
const LONGEST_START_MS = 10_000;
const LONGEST_MS_PER_BYTE = 120;
/** Words can still arrive then, but never let a step take more than this many times as long. */
const STILL_TALKING_MS = 5_000;
const LONGEST_EXTENSION = 2;
/** After a reply in other words, which can still go on. */
const QUIET_AFTER_REPLY_MS = 2_500;

const HEARD_SHARE = 0.6;
const LAST_WORDS = 4;
const LAST_WORDS_SHARE = 0.75;
/** Of the words that say something, how many a step in other words still has. */
const PARAPHRASE_SHARE = 0.4;
const PARAPHRASE_WORDS = 2;
/** With fewer of a step's words than this, a reply is about something else. */
const RELATED_SHARE = 0.4;
/** With this many in the step's order, it is a part of the step. */
const QUOTED_SHARE = 0.8;

/** How many words two texts have in the same order. */
const inOrder = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): number => {
  let row = new Array<number>(right.length + 1).fill(0);
  for (const word of left) {
    const next = [0];
    for (const [index, other] of right.entries())
      next.push(word === other ? row[index]! + 1 : Math.max(row[index + 1]!, next[index]!));
    row = next;
  }
  return row.at(-1)!;
};

/** Words of any request to look at something. That two texts have them in common means nothing. */
const COMMON: ReadonlySet<string> = new Set(
  stemsOf("one open show look see go next take pull bring moment second minute"),
);
/** What someone says to fill the time until they begin. */
const FILLS_TIME =
  /\b(?:(?:one|just a|give me a|a) (?:moment|sec(?:ond)?|minute)|(?:hold|hang) on|let me|bear with me)\b/iu;

const tellingStemsOf = (text: string): ReadonlySet<string> =>
  new Set(Array.from(contentStemsOf(text)).filter((stem) => !COMMON.has(stem)));

/** Tells what the call says of one step from the rest of what it says. */
const listenFor = (say: string) => {
  const wanted = stemsOf(say);
  const content = tellingStemsOf(say);
  const lastContent = Array.from(content).at(-1);
  const isQuote = (words: ReadonlyArray<string>) =>
    words.length > 0 && inOrder(words, wanted) >= words.length * QUOTED_SHARE;
  const shared = (said: ReadonlySet<string>) =>
    Array.from(said).filter((word) => content.has(word)).length;
  /** Whether it says enough of the step that the user has an idea of it. */
  const isCredible = (text: string): boolean => {
    if (content.size === 0) return inOrder(stemsOf(text), wanted) >= wanted.length * HEARD_SHARE;
    const count = shared(tellingStemsOf(text));
    return (
      count >= Math.min(PARAPHRASE_WORDS, content.size) && count >= content.size * PARAPHRASE_SHARE
    );
  };
  return {
    isCredible,
    /** What a reply says of the step, without what only fills the time or is about something else. */
    partOf: (reply: string): string => {
      const text = reply
        .split(/(?<=[.!?…])\s+/u)
        .filter((sentence) => !FILLS_TIME.test(sentence) || isQuote(stemsOf(sentence)))
        .join(" ");
      const said = tellingStemsOf(text);
      const count = shared(said);
      return isQuote(stemsOf(text)) || (count > 0 && count >= said.size * RELATED_SHARE)
        ? text
        : "";
    },
    /**
     * Whether it has most of the step's words, through to the last ones. A step can use its last
     * words more than once, so these have to add to what the words before them already match.
     */
    isAll: (text: string): boolean => {
      const words = stemsOf(text);
      const matched = inOrder(wanted, words);
      const ending = Math.min(LAST_WORDS, wanted.length);
      return (
        wanted.length === 0 ||
        (matched >= wanted.length * HEARD_SHARE &&
          matched > inOrder(wanted.slice(0, -1), words) &&
          matched - inOrder(wanted.slice(0, -ending), words) >= ending * LAST_WORDS_SHARE)
      );
    },
    /** Whether it can be the whole step in other words, and is not just how the step begins. */
    isParaphrase: (text: string): boolean => {
      const words = stemsOf(text);
      const begins =
        words.length < wanted.length &&
        inOrder(words, wanted.slice(0, words.length + 2)) >= words.length * QUOTED_SHARE;
      return (
        !begins &&
        lastContent !== undefined &&
        endsSentence(text) &&
        isCredible(text) &&
        tellingStemsOf(text).has(lastContent)
      );
    },
  };
};

/**
 * Waits until the call has said `say`, by what it reports of its own speech. Codex ends a reply at
 * every "okay" of the user and then goes on with it, and can say something else first: neither is
 * the end. `replying` tells that it was in the middle of another reply when it was asked.
 */
export const awaitSpoken = Effect.fn("liveVoicePresentation.awaitSpoken")(function* (
  say: string,
  replies: Queue.Dequeue<HeardReply>,
  replying: boolean,
): Effect.fn.Return<SpeechEnd> {
  const step = listenFor(say);
  const longest = LONGEST_START_MS + new TextEncoder().encode(say).byteLength * LONGEST_MS_PER_BYTE;
  const startedAt = yield* Clock.currentTimeMillis;
  const latest = startedAt + longest * LONGEST_EXTENSION;
  let deadline = startedAt + longest;
  let quietAt = Number.POSITIVE_INFINITY;
  let heard = "";
  let reply = "";
  let earlier = replying;
  while (true) {
    const until = Math.min(deadline, quietAt);
    const next = yield* Queue.take(replies).pipe(
      Effect.timeoutOption(Math.max(0, until - (yield* Clock.currentTimeMillis))),
    );
    const now = yield* Clock.currentTimeMillis;
    // Sounds that arrive without end must not outrun it either.
    if (Option.isNone(next) || now >= until)
      return quietAt <= deadline
        ? "reply_quiet"
        : step.isCredible(`${heard} ${earlier ? "" : step.partOf(reply)}`)
          ? "timeout"
          : "no_speech";
    const { done, text } = next.value;
    if (!done) {
      reply += text;
      if (isLiveVoiceHum(reply)) continue;
      quietAt = Number.POSITIVE_INFINITY;
      deadline = Math.min(latest, Math.max(deadline, now + STILL_TALKING_MS));
      continue;
    }
    // Its words were chosen before the step was asked for, however alike they are.
    const said = earlier ? "" : reply || text;
    earlier = false;
    reply = "";
    heard = `${heard} ${step.partOf(said)}`.trim();
    if (step.isAll(heard)) return "reply_done";
    quietAt = step.isParaphrase(heard) ? now + QUIET_AFTER_REPLY_MS : Number.POSITIVE_INFINITY;
  }
});

const MAX_WAITING_THREADS = 16;
const WAITING_MS = 15 * 60 * 1_000;

interface WaitingSteps extends PreparedSteps {
  /** The latest request that is in it, by the order they came in. */
  readonly askedAt: number;
}

/** A new one each time, since playing the steps that join it changes its progress. */
export const noSteps = (): WaitingSteps => ({ steps: [], progress: { done: 0 }, askedAt: 0 });

/** Presentations made while no call could play them: one for each thread, the latest of them. */
export class WaitingPresentations {
  /** The one that was looked at last comes last. */
  private readonly decks = new Map<ThreadId, WaitingSteps & { readonly at: number }>();

  get(threadId: ThreadId, now: number): WaitingSteps {
    const deck = this.decks.get(threadId);
    this.decks.delete(threadId);
    if (deck === undefined || now - deck.at >= WAITING_MS) return noSteps();
    this.decks.set(threadId, deck);
    return deck;
  }

  take(threadId: ThreadId, now: number): WaitingSteps {
    const deck = this.get(threadId, now);
    this.decks.delete(threadId);
    return deck;
  }

  put(threadId: ThreadId, { askedAt, progress, steps }: WaitingSteps, now: number): void {
    this.decks.delete(threadId);
    this.decks.set(threadId, { steps, progress, askedAt, at: now });
    if (this.decks.size > MAX_WAITING_THREADS) this.decks.delete(this.decks.keys().next().value!);
  }
}

const RESUME = "t3_live_voice_present({ resume: true })";
const count = (steps: number) => `${steps} presentation step${steps === 1 ? "" : "s"}`;

/** Tells an agent, in front of a spoken request, which steps it can still have played. */
export const describeStepsLeft = (paused: number, waiting: number): string | undefined =>
  paused > 0
    ? `[${count(paused)} paused; you can resume with ${RESUME} or continue normally.]`
    : waiting > 0
      ? `[${count(waiting)} prepared for this thread; play with ${RESUME} once the user wants to hear it.]`
      : undefined;
