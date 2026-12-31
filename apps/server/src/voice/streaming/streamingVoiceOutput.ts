import type { MessageId } from "@t3tools/contracts/baseSchemas";
import {
  STREAMING_VOICE_REPLY_SAMPLE_RATE,
  type StreamingVoiceEvent,
} from "@t3tools/contracts/streamingVoice";
import {
  isLiveVoiceBackchannel,
  LIVE_VOICE_READING_MS_PER_LETTER,
  mayBeLiveVoiceBackchannel,
} from "@t3tools/shared/liveVoiceText";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type { PresentationStop } from "../liveVoicePresentation.ts";

import {
  isStreamingSpeechAccountError,
  type StreamingSpeechError,
} from "./StreamingSpeechError.ts";
import {
  StreamingTts,
  type StreamingTtsConnection,
  type StreamingTtsEvent,
} from "./StreamingTts.ts";

/** About three minutes of audio. Past it, speech waits at the provider for a slow client. */
const MAX_WAITING_BYTES = 8 * 1024 * 1024;
const PCM_BYTES_PER_MS = (STREAMING_VOICE_REPLY_SAMPLE_RATE * 2) / 1_000;
const MAX_AUDIO_AHEAD_MS = 10_000;
const MAX_AUDIO_CHUNK_BYTES = PCM_BYTES_PER_MS * 1_000;
const SILENCE = new Uint8Array(MAX_AUDIO_CHUNK_BYTES);
/** Far more than a client that takes them ever leaves waiting. */
const MAX_WAITING_EVENTS = 1_000;
/** How long an interruption can take to arrive after the client got the words that cause it. */
const INTERRUPT_GRACE_MS = 2_000;
/**
 * Without a new word for this long, the user is not in the middle of saying something. Longer than any
 * silence after which a provider commits a sentence that seems unfinished, which is up to 2.5 seconds.
 */
const STILL_TALKING_MS = 3_000;
/** An "okay" answers a reply that ends this soon after it, and otherwise only says go on. */
const ANSWER_WINDOW = "1 second";
/** By then the user has heard the first word of a reply, also far from the server. */
const FIRST_WORD_MS = 500;
/** Time to find what a step of a presentation shows, however little it says. */
const SHORTEST_MUTED_STEP_MS = 2_500;

export type StreamingVoiceFrame = StreamingVoiceEvent | Uint8Array;

type ReplyOutcome = "played" | "interrupted" | "failed";

/** What a reply is part of. Interrupting one reply silences all that is left of its owner. */
export interface ReplyOwner {
  silenced: boolean;
  /** Set once the client reports hearing a cue that answers this request. */
  presented?: boolean;
  /** The user has heard some of it, as far as the client or the time it took can tell. */
  wasHeard?: boolean;
  /** Nobody asked for it, so all else goes first until it sounds, and after it from then on. */
  readonly isAside?: boolean;
  /** An agent's answer can be overtaken until the client gets it. */
  readonly isAnswer?: boolean;
  readonly onSilenced?: (reason?: PresentationStop) => void;
  readonly onStarted?: (at: number) => void;
  readonly onPlayed?: (messageId: MessageId) => void;
}

interface Reply {
  readonly id: string;
  readonly order: number;
  owner: ReplyOwner;
  /** The saved message it says, if it says one. */
  readonly messageId: MessageId | undefined;
  /** What text-to-speech still has to get. */
  readonly sentences: Queue.Queue<string, Cause.Done>;
  /** What the client still has to get: its text, and the audio of it. */
  items: Array<string | Uint8Array>;
  hasAudio: boolean;
  audioFinished: boolean;
  /** When the client was told of it, and how many replies it knew of by then. */
  startedAt: number | undefined;
  startedAs: number;
  /** Since when the client had nothing to play before it. */
  nextSince: number | undefined;
  audioUntil: number;
  readonly outcome: Deferred.Deferred<ReplyOutcome>;
  /** The same, once it is over. */
  ended: ReplyOutcome | undefined;
  readonly step: SpokenStep;
}

/** What a reply is as a step of a presentation. */
interface SpokenStep {
  /** The request that it answers. */
  readonly answer?: ReplyOwner | undefined;
  /**
   * Called once it is over, before anything else hears of that, if the user heard any of it. With
   * whether they heard it to its end.
   */
  readonly onHeard?: ((isWhole: boolean) => void) | undefined;
}

export interface ReplyWriter {
  /** Speaks whole sentences at once. */
  readonly write: (sentences: string) => void;
  readonly end: () => void;
  /** Makes it part of something else, whose interruption then ends it instead. */
  readonly giveTo: (owner: ReplyOwner) => void;
  /** Ends it wherever it is, also when the client plays it already. */
  readonly cancel: () => void;
  /** What became of it. "unheard" is an interruption before the client was told of it. */
  readonly state: () => "waiting" | "playing" | "unheard" | ReplyOutcome;
  readonly outcome: Deferred.Deferred<ReplyOutcome>;
}

interface Speech {
  readonly connection: StreamingTtsConnection;
  /** Done once the connection is gone, with the error that ended it. */
  readonly lost: Deferred.Deferred<StreamingSpeechError | undefined>;
}

/** Speaks one segment and waits until the user has heard it, or until it could not be spoken. */
export type Say = (
  text: string,
  /** With the row that is to hold it once it was heard. */
  step?: SpokenStep & { readonly messageId?: MessageId },
) => Effect.Effect<"played" | "failed">;

/**
 * Everything one call sends to its client. Replies are spoken and sent one after another, and what
 * the client has not taken yet waits here, where an interruption can still drop it. Other events
 * overtake waiting audio, so a slow client can still react to what the user says.
 */
export const makeStreamingVoiceOutput = Effect.fn("StreamingVoice.makeOutput")(function* (
  callId: string,
  onInterruption: () => void,
  /** Called once more waits for the client than it will ever catch up with. */
  onOverload: () => void,
) {
  const tts = yield* StreamingTts;
  const scope = yield* Effect.scope;
  const clock = yield* Clock.Clock;
  const events: Array<StreamingVoiceEvent> = [];
  /** Replies with something left to send, in the order they play. */
  let replies: ReadonlyArray<Reply> = [];
  /** Replies begun while a presentation runs. Nothing else is said between two of its steps. */
  let held: ReadonlyArray<Reply> = [];
  /** Replies the client knows of and has not reported as played. */
  const playing = new Map<string, Reply>();
  /**
   * Replies that the server ended itself, and how many the client had been told of by then. It can
   * still interrupt one of them, and that is not about what began since.
   */
  const withdrawn = new Map<string, number>();
  let started = 0;
  const toSpeak = yield* Queue.unbounded<Reply>();
  const sendable = Latch.makeUnsafe();
  const room = Latch.makeUnsafe(true);
  const quiet = Latch.makeUnsafe(true);
  const silent = Latch.makeUnsafe(true);
  const connecting = yield* Semaphore.make(1);
  let waitingBytes = 0;
  let waitingTexts = 0;
  /** Estimated end of all audio still at the client, including earlier queued replies. */
  let audioUntil = 0;
  let begun = 0;
  /** The client ignores everything that comes before `ready`, so nothing may. */
  let isReady = false;
  let ended = false;
  let presentation: ReplyOwner | undefined;
  /** Done once the presentation is over, with all that it does then. */
  let presented: Deferred.Deferred<void> | undefined;
  /** The same of the presentation that the user last said something over. */
  let talkedOver: Deferred.Deferred<void> | undefined;
  /**
   * Set while the client may interrupt on words it was just sent. It cancels every reply it knows
   * of by then, so the answer to those words must not start before.
   */
  let interruptExpected: symbol | undefined;
  /** Set while the user is in the middle of saying something. Nothing begins over that. */
  let talking: symbol | undefined;
  let routing = 0;
  /** What they have said of it. A provider can repeat that for as long as it hears a noise. */
  let saying = "";
  /** Whether the client was told of any segment of the presentation. */
  let hasBegun = false;
  let speech: Speech | undefined;
  let muted = false;
  let speaking:
    | {
        readonly speech: Speech;
        readonly contextId: string;
        readonly reply: Reply;
        readonly finished: Deferred.Deferred<void>;
      }
    | undefined;

  let changing = false;
  let wakes: Array<() => void> = [];
  /** Waking a fiber runs it at once, so nothing is woken before a change is complete. */
  const change = <A>(apply: () => A): A => {
    if (changing) return apply();
    changing = true;
    const result = apply();
    changing = false;
    const due = wakes;
    wakes = [];
    for (const wake of due) wake();
    if (waitingBytes < MAX_WAITING_BYTES) room.openUnsafe();
    if (playing.size === 0) quiet.openUnsafe();
    if (talking === undefined) silent.openUnsafe();
    sendable.openUnsafe();
    if (events.length + waitingTexts + replies.length + held.length > MAX_WAITING_EVENTS)
      onOverload();
    return result;
  };

  const send = (event: StreamingVoiceEvent) =>
    change(() => {
      if (ended) return;
      const isTranscript = event.type === "transcript-partial" || event.type === "transcript-final";
      if (isTranscript && events.at(-1)?.type === "transcript-partial") events.pop();
      events.push(event);
    });

  /** Whether the user has begun to hear a reply that the client can no longer tell of. */
  const isBeingHeard = ({ nextSince }: Reply) =>
    nextSince !== undefined && clock.currentTimeMillisUnsafe() - nextSince >= FIRST_WORD_MS;

  /** This and the next three are steps of a change. */
  const settle = (reply: Reply, outcome: ReplyOutcome, isHeard = isBeingHeard(reply)) => {
    if (isHeard) {
      const { answer, onHeard } = reply.step;
      onHeard?.(outcome === "played");
      (answer ?? reply.owner).wasHeard = true;
      if (answer !== undefined) answer.presented = true;
    }
    for (const item of reply.items)
      if (typeof item === "string") waitingTexts -= 1;
      else waitingBytes -= item.byteLength;
    reply.items = [];
    replies = replies.filter((other) => other !== reply);
    held = held.filter((other) => other !== reply);
    playing.delete(reply.id);
    if (reply.audioUntil === audioUntil) {
      audioUntil = 0;
      for (const other of playing.values()) audioUntil = Math.max(audioUntil, other.audioUntil);
    }
    reply.ended ??= outcome;
    if (playing.size === 0) interruptExpected = undefined;
    wakes.push(() => Deferred.doneUnsafe(reply.outcome, Effect.succeed(outcome)));
  };

  const silence = (owner: ReplyOwner | undefined, reason?: PresentationStop) => {
    if (owner === undefined || owner.silenced) return;
    owner.silenced = true;
    wakes.push(() => owner.onSilenced?.(reason));
    for (const reply of [...replies, ...held])
      if (reply.owner === owner && reply.startedAt === undefined) settle(reply, "interrupted");
  };

  const cancel = (reply: Reply) => {
    if (reply.ended !== undefined) return;
    if (reply.startedAt !== undefined) {
      withdrawn.set(reply.id, started);
      send({ type: "reply-interrupted", replyId: reply.id });
    }
    settle(reply, "interrupted");
  };

  const dropWaitingAsides = () => {
    for (const reply of replies)
      if (reply.owner.isAside && reply.startedAt === undefined) cancel(reply);
  };

  /** Stops it without a word from the client. This is a step of a change too. */
  const stopPresentation = (reason: PresentationStop) => {
    for (const reply of playing.values()) if (reply.owner === presentation) cancel(reply);
    silence(presentation, reason);
  };

  const next = (now: number): StreamingVoiceFrame | number | undefined => {
    if (!isReady && !ended) return undefined;
    const event = events.shift();
    if (event !== undefined) return event;
    const reply = replies[0];
    if (reply === undefined) return undefined;
    const replyId = reply.id;
    if (reply.startedAt === undefined) {
      if (!reply.hasAudio || interruptExpected !== undefined || talking !== undefined)
        return undefined;
      if (routing > 0 && reply.owner.isAnswer) return undefined;
      // An interruption takes along all that the client knows of.
      for (const { owner } of playing.values()) if (owner.isAside) return undefined;
      reply.startedAt = now;
      reply.startedAs = started += 1;
      if (playing.size === 0) reply.nextSince = now;
      playing.set(replyId, reply);
      quiet.closeUnsafe();
      if (reply.owner === presentation) hasBegun = true;
      (reply.step.answer ?? reply.owner).onStarted?.(now);
      return { type: "reply-started", replyId };
    }
    let index = 0;
    const first = reply.items[0];
    if (first instanceof Uint8Array) {
      const end = Math.max(now, audioUntil) + first.byteLength / PCM_BYTES_PER_MS;
      const delay = Math.ceil(end - now - MAX_AUDIO_AHEAD_MS);
      if (delay > 0) {
        index = waitingTexts === 0 ? -1 : reply.items.findIndex((item) => typeof item === "string");
        if (index < 0) return delay;
      } else {
        audioUntil = reply.audioUntil = end;
      }
    }
    const item = index === 0 ? reply.items.shift() : reply.items.splice(index, 1)[0];
    if (typeof item === "string") {
      waitingTexts -= 1;
      const { messageId } = reply;
      const row = messageId === undefined ? {} : { messageId };
      return { type: "reply-text", replyId, delta: item, ...row };
    }
    if (item !== undefined) {
      waitingBytes -= item.byteLength;
      return item;
    }
    if (!reply.audioFinished) return undefined;
    replies = replies.slice(1);
    return { type: "reply-audio-finished", replyId };
  };

  const take: Effect.Effect<StreamingVoiceFrame, Cause.Done> = Effect.flatMap(
    Clock.currentTimeMillis,
    (now) => {
      const frame = change(() => next(now));
      if (frame !== undefined && typeof frame !== "number") return Effect.succeed(frame);
      if (ended) return Cause.done();
      sendable.closeUnsafe();
      const wake =
        frame === undefined
          ? sendable.await
          : sendable.await.pipe(
              Effect.timeoutOrElse({ duration: frame, orElse: () => Effect.void }),
            );
      return Effect.andThen(wake, take);
    },
  );

  const hearSpeech = (from: Speech, event: StreamingTtsEvent): Effect.Effect<unknown> => {
    if (speaking?.speech !== from || speaking.contextId !== event.contextId) return Effect.void;
    const { finished, reply } = speaking;
    if (!replies.includes(reply)) return Effect.void;
    if (event.type === "finished") return Deferred.succeed(finished, undefined);
    const wake = !reply.hasAudio || reply.items.length === 0;
    for (let offset = 0; offset < event.pcm.byteLength; offset += MAX_AUDIO_CHUNK_BYTES)
      reply.items.push(event.pcm.subarray(offset, offset + MAX_AUDIO_CHUNK_BYTES));
    reply.hasAudio = true;
    waitingBytes += event.pcm.byteLength;
    if (waitingBytes >= MAX_WAITING_BYTES) room.closeUnsafe();
    if (wake) sendable.openUnsafe();
    return room.await;
  };

  /** Stands in for text-to-speech on a muted call: silence, for as long as reading takes. */
  const silentVoice: Speech = {
    connection: {
      startReply: Effect.sync(() => {
        const contextId = "silent";
        return {
          contextId,
          write: (text) => {
            const ms = text.trim().length * LIVE_VOICE_READING_MS_PER_LETTER;
            // A step is written in one piece. Other replies must not hold back the next one.
            const isStep = speaking?.reply.owner === presentation;
            let left = Math.max(isStep ? SHORTEST_MUTED_STEP_MS : 0, ms) * PCM_BYTES_PER_MS;
            return Effect.whileLoop({
              while: () => left > 0,
              body: () => {
                const pcm = SILENCE.subarray(0, left);
                return hearSpeech(silentVoice, { type: "audio", contextId, pcm, words: [] });
              },
              step: () => {
                left -= SILENCE.byteLength;
              },
            });
          },
          flush: Effect.void,
          finish: Effect.suspend(() =>
            hearSpeech(silentVoice, { type: "finished", contextId, words: [] }),
          ),
          cancel: Effect.void,
        };
      }),
      events: Stream.empty,
    },
    lost: Deferred.makeUnsafe(),
  };

  /** Connects unless it is connected. Call it ahead of a reply, so that the reply need not wait. */
  const connect = connecting.withPermit(
    Effect.gen(function* () {
      if (speech !== undefined) return speech;
      const speechScope = yield* Scope.fork(scope);
      const connection = yield* tts.connect().pipe(
        Scope.provide(speechScope),
        Effect.tapError(({ _tag, provider }) =>
          Effect.logWarning("Streaming voice could not connect to text-to-speech.", {
            callId,
            provider,
            error: _tag,
          }),
        ),
        Effect.onError(() => Scope.close(speechScope, Exit.void)),
      );
      const lost = yield* Deferred.make<StreamingSpeechError | undefined>();
      const opened: Speech = { connection, lost };
      let lostTo: StreamingSpeechError | undefined;
      speech = opened;
      yield* connection.events.pipe(
        Stream.runForEach((event) => Effect.suspend(() => hearSpeech(opened, event))),
        Effect.catch((error) => {
          lostTo = error;
          return Effect.logWarning("Streaming voice lost text-to-speech.", {
            callId,
            provider: error.provider,
            error: error._tag,
          });
        }),
        Effect.ensuring(
          Effect.suspend(() => {
            if (speech === opened) speech = undefined;
            return Effect.andThen(
              Deferred.succeed(opened.lost, lostTo),
              Scope.close(speechScope, Exit.void),
            );
          }),
        ),
        Effect.forkIn(scope),
      );
      return opened;
    }),
  );

  /* Runs for every reply of a turn, whose span covers it. */
  const synthesize = Effect.fnUntraced(function* (reply: Reply) {
    const first = yield* Queue.take(reply.sentences);
    const connected = muted ? silentVoice : yield* connect;
    const spoken = yield* connected.connection.startReply;
    const finished = yield* Deferred.make<void>();
    speaking = { speech: connected, contextId: spoken.contextId, reply, finished };
    yield* Stream.concat(Stream.make(first), Stream.fromQueue(reply.sentences)).pipe(
      Stream.runForEach((sentences) => {
        change(() => {
          reply.items.push(sentences);
          waitingTexts += 1;
        });
        return Effect.andThen(spoken.write(sentences), spoken.flush);
      }),
      Effect.andThen(spoken.finish),
      Effect.andThen(Deferred.await(finished)),
      Effect.raceFirst(
        Effect.flatMap(Deferred.await(connected.lost), (error) =>
          Effect.fail(error ?? ("speech_lost" as const)),
        ),
      ),
      Effect.onError(() => spoken.cancel),
    );
  });

  const speak = (reply: Reply) =>
    synthesize(reply).pipe(
      // It had nothing to say.
      Effect.catchIf(Cause.isDone, () => Effect.void),
      Effect.andThen(
        Effect.sync(() => {
          change(() => {
            reply.audioFinished = true;
            if (!reply.hasAudio) settle(reply, "played");
          });
        }),
      ),
      // The user can turn the voice back on until the next one begins.
      Effect.andThen(
        Effect.suspend(() => (speaking?.speech === silentVoice ? Effect.never : Effect.void)),
      ),
      Effect.raceFirst(Deferred.await(reply.outcome)),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.sync(() =>
            change(() => {
              const error = Option.getOrUndefined(Cause.findErrorOption(cause));
              if (reply.startedAt !== undefined)
                send({ type: "reply-interrupted", replyId: reply.id });
              settle(reply, "failed");
              send({
                type: "error",
                message: isStreamingSpeechAccountError(error)
                  ? error.message
                  : "Part of the reply could not be spoken. All of it is in the thread.",
              });
            }),
          ),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          speaking = undefined;
        }),
      ),
    );

  yield* Queue.take(toSpeak).pipe(
    Effect.flatMap((reply) => (reply.ended === undefined ? speak(reply) : Effect.void)),
    Effect.forever,
    Effect.forkIn(scope),
  );

  const enqueue = (reply: Reply) => {
    replies = [...replies, reply];
    Queue.offerUnsafe(toSpeak, reply);
  };

  /** A step of a change. */
  const releaseHeld = () => {
    const waiting = held;
    held = [];
    for (const reply of waiting)
      if (reply.owner.presented === true) settle(reply, "interrupted");
      else enqueue(reply);
  };

  /* Runs for every message of a turn, whose span covers it. */
  const begin = Effect.fnUntraced(function* (
    owner: ReplyOwner,
    messageId?: MessageId,
    step: SpokenStep = {},
  ): Effect.fn.Return<ReplyWriter> {
    change(dropWaitingAsides);
    const sentences = yield* Queue.unbounded<string, Cause.Done>();
    const order = (begun += 1);
    const reply: Reply = {
      id: `${callId}:reply:${order}`,
      order,
      owner,
      messageId,
      sentences,
      items: [],
      hasAudio: false,
      audioFinished: false,
      startedAt: undefined,
      startedAs: 0,
      nextSince: undefined,
      audioUntil: 0,
      outcome: Deferred.makeUnsafe(),
      ended: undefined,
      step,
    };
    if (ended || owner.silenced || owner.presented === true) {
      reply.ended = "interrupted";
      Deferred.doneUnsafe(reply.outcome, Effect.succeed("interrupted"));
    } else if (presentation !== undefined && presentation !== owner) held = [...held, reply];
    else enqueue(reply);
    return {
      write: (text) => {
        Queue.offerUnsafe(sentences, text);
      },
      end: () => {
        Queue.endUnsafe(sentences);
      },
      giveTo: (next) => {
        reply.owner = next;
        if (reply.startedAt !== undefined) next.onStarted?.(reply.startedAt);
      },
      cancel: () => change(() => cancel(reply)),
      state: () => {
        const isStarted = reply.startedAt !== undefined;
        if (reply.ended === undefined) return isStarted ? "playing" : "waiting";
        return reply.ended === "interrupted" && !isStarted ? "unheard" : reply.ended;
      },
      outcome: reply.outcome,
    };
  });

  return {
    frames: Stream.fromEffectRepeat(take),
    send,
    /** Opens the call for the client. What waits already follows these. */
    start: (...first: ReadonlyArray<StreamingVoiceEvent>) =>
      change(() => {
        events.unshift(...first);
        isReady = true;
      }),
    connect: Effect.suspend(() => (muted ? Effect.void : Effect.asVoid(connect))),
    /** For the replies that begin from here on. */
    setMuted: (next: boolean) => {
      muted = next;
    },
    begin,
    hasEnded: () => ended,
    /** Final words can still be for the Stage alone. Keep answers here until we know. */
    holdAnswers: () => {
      routing += 1;
      return Effect.sync(() => {
        routing -= 1;
        if (routing === 0) sendable.openUnsafe();
      });
    },
    /** Whether nothing is being said or about to be. */
    isQuiet: () =>
      presentation === undefined && playing.size === 0 && replies.length === 0 && held.length === 0,
    /** Passes on what the user says, and does what the client leaves to the server. */
    hearWords: (text: string, final: boolean, messageId?: MessageId): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (text.trim() !== "") change(dropWaitingAsides);
        const isBackchannel = (final ? isLiveVoiceBackchannel : mayBeLiveVoiceBackchannel)(text);
        const isNew = final || text !== saying;
        saying = final ? "" : text;
        // An "okay" need not become a request, so its row is not certain yet.
        const row = messageId === undefined || isBackchannel ? {} : { messageId };
        send(
          final ? { type: "transcript-final", text, ...row } : { type: "transcript-partial", text },
        );
        if (isBackchannel)
          change(() => {
            talking = undefined;
          });
        if (isBackchannel || !isNew) return Effect.void;
        // Partial words count too, since they can be acted on before they are final.
        if (presentation !== undefined) talkedOver = presented;
        const asked = final ? presentation : undefined;
        const words = Symbol();
        change(() => {
          // Between two segments the client has nothing to interrupt. Before the first one, it only
          // waits for words that are not final, since a noise can be all that is behind them.
          const isCut = presentation !== undefined && hasBegun && playing.size === 0;
          if (final || isCut) onInterruption();
          if (isCut || (final && !hasBegun)) silence(presentation, "barge_in");
          if (playing.size > 0) interruptExpected = words;
          talking = final ? undefined : words;
          if (!final) silent.closeUnsafe();
        });
        const after = (delay: number, run: () => void) =>
          Effect.sleep(delay).pipe(
            Effect.andThen(Effect.sync(() => change(run))),
            Effect.forkIn(scope),
          );
        return Effect.all(
          [
            final
              ? Effect.void
              : after(STILL_TALKING_MS, () => {
                  if (talking === words) talking = undefined;
                }),
            interruptExpected === undefined
              ? Effect.void
              : after(INTERRUPT_GRACE_MS, () => {
                  if (interruptExpected === words) interruptExpected = undefined;
                  // The request goes out now, and its agent has to know where the presentation stopped.
                  if (asked !== undefined && asked === presentation) stopPresentation("barge_in");
                }),
          ],
          { discard: true },
        );
      }),
    /** Whether an "okay" said now only means go on, rather than answering what was just asked. */
    isMidSpeech: Effect.suspend(() =>
      presentation !== undefined
        ? Effect.succeed(true)
        : quiet.await.pipe(
            Effect.as(false),
            Effect.timeoutOrElse({
              duration: ANSWER_WINDOW,
              orElse: () => Effect.succeed(true),
            }),
          ),
    ),
    interrupt: (replyId: string, playedMs: number) =>
      change(() => {
        const named = playing.get(replyId);
        const known = named === undefined ? withdrawn.get(replyId) : started;
        interruptExpected = undefined;
        // It has failed, and nothing that began since is what the user talked over.
        if (known === undefined) return send({ type: "reply-interrupted", replyId });
        const from = named?.order ?? 0;
        const cancelled = Array.from(playing.values()).filter(
          ({ order, startedAs }) => order >= from && startedAs <= known,
        );
        // A presentation of which it names nothing is not what the user talked over, nor is one that
        // is only being prepared.
        if (cancelled.some(({ owner }) => owner === presentation)) onInterruption();
        for (const { owner } of cancelled) silence(owner, "barge_in");
        for (const reply of cancelled)
          settle(reply, "interrupted", reply.id === replyId && playedMs > 0);
        // The client plays nothing until it hears about the reply it named, whatever became of it.
        for (const id of new Set([replyId, ...cancelled.map(({ id }) => id)]))
          send({ type: "reply-interrupted", replyId: id });
      }),
    finishPlayback: (replyId: string) =>
      change(() => {
        const reply = playing.get(replyId);
        if (reply === undefined || replies.includes(reply)) return;
        if (reply.messageId !== undefined) reply.owner.onPlayed?.(reply.messageId);
        // The user's words came as it ended, too late for the client to interrupt it.
        if (interruptExpected !== undefined && playing.size === 1 && reply.owner === presentation)
          silence(presentation, "barge_in");
        settle(reply, "played", true);
        const [next] = playing.values();
        if (next !== undefined) next.nextSince = clock.currentTimeMillisUnsafe();
      }),
    /**
     * Replaces a running one, and ends as "stopped" on an interruption or the user's words. It
     * begins once the user is not in the middle of saying something. Other replies wait until it is
     * over, and `request` gets none once a step was heard.
     */
    present: <E, R>(
      play: (say: Say) => Effect.Effect<void, E, R>,
      request?: ReplyOwner,
      onStop?: (reason: PresentationStop) => void,
    ): Effect.Effect<"finished" | "stopped", E, R> =>
      Effect.suspend(() => {
        if (ended) return Effect.succeed("stopped" as const);
        const stopped = Deferred.makeUnsafe<void>();
        const owner: ReplyOwner = {
          silenced: false,
          onSilenced: (reason) => {
            if (reason !== undefined) onStop?.(reason);
            Deferred.doneUnsafe(stopped, Effect.void);
          },
        };
        // Take over before the previous presentation can release the replies held behind it.
        change(() => {
          silence(presentation, "replaced");
          dropWaitingAsides();
          presentation = owner;
          hasBegun = false;
        });
        const isOver = (presented = Deferred.makeUnsafe<void>());
        const say: Say = Effect.fnUntraced(function* (text, step) {
          const reply = yield* begin(owner, step?.messageId, {
            answer: step?.answer ?? request,
            onHeard: step?.onHeard,
          });
          reply.write(text);
          reply.end();
          // Before what waits for it winds up, which has to know whether any of it was heard.
          const outcome = yield* Deferred.await(reply.outcome).pipe(
            Effect.onInterrupt(() => Effect.sync(reply.cancel)),
          );
          return outcome === "interrupted" ? yield* Effect.never : outcome;
        });
        // A reply can still be waiting for audio, or entirely at the client. New replies are held.
        const earlier = new Set([...playing.values(), ...replies]);
        return Effect.forEach(earlier, (reply) => Deferred.await(reply.outcome), {
          discard: true,
        }).pipe(
          Effect.andThen(silent.await),
          Effect.andThen(play(say)),
          Effect.raceFirst(Deferred.await(stopped)),
          Effect.andThen(Effect.sync(() => (owner.silenced ? "stopped" : "finished"))),
          Effect.ensuring(
            Effect.sync(() => {
              change(() => {
                silence(owner);
                if (presentation === owner) presentation = undefined;
                if (presentation === undefined) releaseHeld();
                wakes.push(() => Deferred.doneUnsafe(isOver, Effect.void));
              });
            }),
          ),
        );
      }),
    /**
     * Waits for the end of a presentation that the user has said something over, so that the thread
     * has what they heard of it first. No request waits forever for what is slow to be saved.
     */
    awaitPresentation: Effect.suspend(() =>
      talkedOver === undefined
        ? Effect.void
        : Deferred.await(talkedOver).pipe(
            Effect.timeoutOption(2 * INTERRUPT_GRACE_MS),
            Effect.asVoid,
          ),
    ),
    /** The call moves on, and a presentation is about the thread it leaves. */
    stopPresenting: () => change(() => stopPresentation("thread_switched")),
    /** Drops what is left to say. Nothing is sent after `closed`. */
    end: (error?: string) =>
      change(() => {
        for (const reply of [...replies, ...held]) cancel(reply);
        for (const reply of playing.values()) settle(reply, "interrupted");
        send({ type: "closed", ...(error === undefined ? {} : { error }) });
        ended = true;
        silence(presentation, "call_ended");
      }),
  };
});

export type StreamingVoiceOutput = Effect.Success<ReturnType<typeof makeStreamingVoiceOutput>>;
