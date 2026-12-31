import {
  CommandId,
  MessageId,
  type ProjectId,
  type RunId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isLiveVoiceMessageId,
  LiveVoiceRpcError,
  type LiveVoiceHandoffConfig,
} from "@t3tools/contracts/liveVoice";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { isLiveVoiceBackchannel } from "@t3tools/shared/liveVoiceText";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { extendsPrefix } from "../../orchestration-v2/assistantStreaming.ts";
import type * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { cancelledBeforeStart } from "../../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { boundSpeech, describeElsewhere, finalAnswer, nameAloud } from "../liveVoiceContext.ts";
import { liveVoiceLimitOutcome, MODEL_RATE_LIMIT_NOTICE } from "../liveVoiceFailure.ts";
import * as LiveVoiceHandoffContext from "../LiveVoiceHandoffContext.ts";
import type { LiveVoiceCallModel } from "../liveVoiceModels.ts";
import type { PresentationNote } from "../liveVoicePresentation.ts";
import { makeSpokenTextFilter, type SpokenTextFilter } from "./spokenText.ts";
import { makeSessionFollower } from "./streamingVoiceSessions.ts";
import { makeStreamingVoiceSettings, type StreamingVoicePicks } from "./streamingVoiceSettings.ts";
import type { ReplyOwner, ReplyWriter, StreamingVoiceOutput } from "./streamingVoiceOutput.ts";

/** Adds what this engine needs to the note that every spoken request already carries. */
const spokenNote = (skipped: number) => {
  const missed =
    skipped === 0
      ? ""
      : ` The user did not hear your last ${skipped === 1 ? "reply" : `${skipped} replies`}. Carry over only what matters.`;
  return `[The user is talking to you on a live voice call and hears each sentence as you write it.${missed} Answer at once and briefly, in plain spoken sentences without markdown, lists or code.]`;
};

const NOTICES = {
  unsent: "Sorry, that did not reach the thread. Please say it again.",
  failed: "Sorry, that request failed. The details are in the thread. You can ask again.",
  rateLimited: MODEL_RATE_LIMIT_NOTICE,
  stopped: "That request was stopped.",
  silent: "That is done. The details are in the thread.",
  approval: "I need your approval in the thread before I can go on.",
  question: "I have a question for you. Please answer it in the thread.",
} as const;
const isLiveVoiceRpcError = Schema.is(LiveVoiceRpcError);
type Notice = keyof typeof NOTICES;

/** The same once the call has left the thread, so that "the thread" would be another one. */
const NOTICES_ELSEWHERE: Record<Notice, (thread: string) => string> = {
  unsent: (thread) => `Sorry, something you said did not reach the other thread ${thread}.`,
  failed: (thread) =>
    `Sorry, your request on the other thread ${thread} failed. The details are there.`,
  rateLimited: (thread) =>
    `The model on the other thread ${thread} hit its rate limit. Switch back to choose another model there.`,
  stopped: (thread) => `Your request on the other thread ${thread} was stopped.`,
  silent: (thread) =>
    `The other thread ${thread} is done with your request. The details are there.`,
  approval: (thread) => `The other thread ${thread} needs your approval before it can go on.`,
  question: (thread) =>
    `The other thread ${thread} has a question for you. Please answer it there.`,
};

/** How long a run that was cut can wait for the one that goes on with it, as on a Codex call. */
const CONTINUATION_WAIT_MS = 30 * 60 * 1_000;

const WORKING = "Still working.";
/** Seconds without a word after which the user cannot tell whether the agent still works. */
const LONG_SILENCE_S = 7;

/** OpenAI's Computer Use plugin has agents send this as a message of its own. It is a signal. */
const BROWSER_COMPLETE = "::browser-complete{";

type AssistantItem = Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }>;

/** Something the user said, and the message it is saved as if it asks for something. */
export interface SpokenRequest {
  readonly number: number;
  readonly messageId: MessageId;
  readonly text: string;
  readonly speechEndedAt: number;
  /** What the agent is to know of it. */
  readonly note?: string | undefined;
  /** Shared by the calls that go on with it, since an earlier one can still be busy with it. */
  readonly direct: {
    /** What the call itself says to it, instead of the thread's agent. */
    confirmation?: string;
  };
}

/** One thing the user asked for, and the speech that answers it. */
export interface StreamingVoiceTurn extends SpokenRequest, ReplyOwner {
  /** Messages the user has heard whole. */
  readonly heard: Set<MessageId>;
  /** How far to skip on rejoin. The agent can still add to the same message. */
  readonly skipped: Map<MessageId, number>;
  sentAt?: number;
  firstTextAt?: number;
  firstSentenceAt?: number;
  firstAudioAt?: number;
  delivery?: ThreadManagementService.ThreadManagementSendResult["delivery"];
  /** Why it ended. Its last reply can still be playing. */
  end?: string | undefined;
  speechFailed?: true;
  /** The call has said that the agent still works on it. */
  saidWorking?: true;
  logged?: true;
}

/** A request of an earlier call, with what that call knew of the answer if a thread had it. */
export type OwedRequest = SpokenRequest &
  Partial<Pick<StreamingVoiceTurn, "heard" | "skipped" | "presented">>;

/** The row that holds what the call itself said to a request. */
export const confirmationId = ({ messageId }: SpokenRequest) =>
  MessageId.make(`${messageId}:confirmation`);

/** Where a call is. All its turns read this, as they go on after it has left their thread. */
export interface CallPosition {
  threadId: ThreadId;
  previousThreadId: ThreadId | undefined;
  /**
   * The request whose agent brought the call here. It says so itself and stays audible, and the call
   * says it when that agent does not.
   */
  movedBy:
    | { readonly messageId: MessageId; readonly confirmation: string; confirmed: boolean }
    | undefined;
}

/** What a thread's agent wrote by itself about work it had handed to others. */
interface TaskNews {
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly text: string;
}

/** One message of an agent, as far as it was given to speech. */
interface SpokenMessage {
  item: AssistantItem;
  /** Undefined when it answers nothing that was asked on this call. */
  turn: StreamingVoiceTurn | undefined;
  readonly filter: SpokenTextFilter;
  text: string;
  spoken: boolean;
  done: boolean;
  /** It began while a typed message was on its way, which it can be the answer to. */
  waiting: boolean;
  reply: ReplyWriter | undefined;
  /** The last reply that said it, which knows whether it was heard. */
  speech: ReplyWriter | undefined;
}

interface RunTrack {
  /** What its agent answers now. Undefined for what the user typed or another thread sent. */
  turn: StreamingVoiceTurn | undefined;
  /** What it was started for. */
  readonly startedFor: StreamingVoiceTurn | undefined;
  /** Every request of this call that it took. */
  readonly taken: Set<StreamingVoiceTurn>;
  /** The prompts its agent has read, and when the last one was sent. */
  readonly read: Set<MessageId>;
  lastSentAt: number;
  /** What the user typed into it and its agent can have read without this call knowing yet. */
  readonly typed: Set<MessageId>;
  readonly messages: Map<MessageId, SpokenMessage>;
  model: string | undefined;
  /** Set once it has ended. */
  run: OrchestrationV2Run | undefined;
  /** Whether no other run goes on with it, so that this was its end. */
  concluded: boolean;
  /** Whether the user was told that it failed. */
  toldFailure: boolean;
}

const millis = (at: DateTime.Utc | null): number => (at === null ? 0 : DateTime.toEpochMillis(at));

/** Whether it tells an agent of work that it had handed to a task, a subagent or another thread. */
const isTaskReport = ({
  delegatedCompletion,
  notification,
}: OrchestrationV2ConversationMessage): boolean => {
  if (delegatedCompletion !== undefined) return true;
  const source = notification?.source;
  return (
    source?.kind === "delegated_task" ||
    source?.kind === "subagent" ||
    (source?.kind === "system" && source.launchedThreadId !== undefined)
  );
};

/** Why the user heard nothing of an answer, as far as the server knows. Null if they did. */
const unheardReason = (turn: StreamingVoiceTurn): string | null => {
  const { end = "call_ended", firstAudioAt, firstSentenceAt, silenced, speechFailed } = turn;
  if (turn.wasHeard) return null;
  if (speechFailed) return "speech_failed";
  if (turn.skipped.size > 0) return "talked_over";
  if (end === "interrupted") return silenced ? "talked_over" : "stopped";
  if (firstAudioAt !== undefined) return "unconfirmed";
  if (end !== "completed") return end;
  return firstSentenceAt === undefined ? "no_text" : "no_audio";
};

const newMessage = (
  item: AssistantItem,
  turn: StreamingVoiceTurn | undefined,
  state: Pick<SpokenMessage, "done" | "waiting">,
): SpokenMessage => {
  const skipped = turn?.skipped.get(item.messageId) ?? 0;
  const text = skipped === 0 ? "" : item.text.trimStart().slice(0, skipped);
  const filter = makeSpokenTextFilter();
  if (skipped > 0) filter.push(text);
  return {
    item,
    turn,
    filter,
    text,
    spoken: skipped > 0,
    reply: undefined,
    speech: undefined,
    waiting: state.waiting,
    done: state.done || (skipped > 0 && !item.streaming && item.text.trimStart().length <= skipped),
  };
};

/**
 * Asks a thread's agent what the user says and speaks the answers. An interruption silences a request
 * but not its run: as on a Codex call, the thread goes on working, and new words join that work.
 *
 * A call has one of these for each thread it was asked something on. Once it has left a thread, the
 * work there is said in one piece when it is over, since two threads cannot talk at once.
 */
export const makeStreamingVoiceTurns = Effect.fn("StreamingVoice.makeTurns")(function* (input: {
  readonly callId: string;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly afterSequence: number;
  readonly pickedAfter: number;
  readonly runConfig: LiveVoiceHandoffConfig | undefined;
  readonly lastPicks: StreamingVoicePicks | undefined;
  readonly callModel: LiveVoiceCallModel;
  /** What the last call on the thread left. */
  readonly owed: ReadonlyArray<OwedRequest>;
  /** The call this one goes on with, if the server lost all it knew of it in a restart. */
  readonly forgottenCallId: string | undefined;
  readonly output: StreamingVoiceOutput;
  readonly position: CallPosition;
  /** What the agent is to know of the call with the next request. */
  readonly callNote: Effect.Effect<PresentationNote | undefined>;
  /** Called when the call has left the thread and nothing it was asked there is open anymore. */
  readonly onIdle: () => void;
}) {
  const { callId, output, position, projectId, threadId } = input;
  const isHere = () => position.threadId === threadId;
  /** Whether an answer is said as it is written. */
  const isFollowed = (turn: StreamingVoiceTurn) =>
    isHere() || position.movedBy?.messageId === turn.messageId;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const handoffContext = yield* LiveVoiceHandoffContext.LiveVoiceHandoffContext;
  const scope = yield* Effect.scope;
  const turns = new Map<MessageId, StreamingVoiceTurn>();
  const tracks = new Map<RunId, RunTrack>();
  /** Whose answer each reply that is not over yet is part of. */
  const openReplies = new Map<ReplyWriter, StreamingVoiceTurn>();
  /** Everything that happens to a turn, one at a time. */
  const jobs = yield* Queue.unbounded<Effect.Effect<void>>();
  const closed = yield* Deferred.make<undefined>();
  /** Approvals and questions that the user was told of. */
  const asked = new Set<RuntimeRequestId>();
  const notices = new Map<ReplyWriter, Notice>();
  /** What the user has not heard when the call left. */
  let unsaidNotices: ReadonlyArray<Notice> = [];
  /** The latest that waits for a silence. The thread has what it replaces. */
  let news: TaskNews | undefined;
  /** The last thing said into a silence, which nobody had asked for. */
  let aside: ReplyWriter | undefined;
  // Causes can quote what was said, so logs name only the kind of failure.
  const warn = (message: string) => (cause: Cause.Cause<unknown>) => {
    const error = Cause.squash(cause);
    return Effect.logWarning(message, {
      callId,
      error:
        typeof error === "object" && error !== null && "_tag" in error
          ? String(error._tag)
          : "Defect",
    });
  };

  const settings = yield* makeStreamingVoiceSettings({ ...input, isHere, warn });

  const inOrder = <E>(job: Effect.Effect<void, E>) =>
    Queue.offer(
      jobs,
      job.pipe(Effect.catchCause(warn("Streaming voice could not follow a turn."))),
    );

  const logTurn = (turn: StreamingVoiceTurn) =>
    Effect.suspend(() => {
      if (turn.logged) return Effect.void;
      turn.logged = true;
      const since = (at: number | undefined) => (at === undefined ? null : at - turn.speechEndedAt);
      return Effect.logInfo("streaming_voice.turn", {
        callId,
        threadId,
        turn: turn.number,
        model: Array.from(tracks.values()).findLast(({ taken }) => taken.has(turn))?.model ?? null,
        delivery: turn.delivery ?? null,
        end: turn.end ?? "call_ended",
        unheardReason: unheardReason(turn),
        speechEndToSentMs: since(turn.sentAt),
        speechEndToFirstTextMs: since(turn.firstTextAt),
        speechEndToFirstSentenceMs: since(turn.firstSentenceAt),
        speechEndToFirstAudioMs: since(turn.firstAudioAt),
      });
    });
  const isOver = (turn: StreamingVoiceTurn) =>
    turn.end !== undefined && !Array.from(openReplies.values()).includes(turn);
  const isIdle = () =>
    !isHere() && unsaidNotices.length === 0 && Array.from(turns.values()).every(isOver);
  const checkIdle = () => {
    if (isIdle()) input.onIdle();
  };
  const settle = (turn: StreamingVoiceTurn, end?: string) => {
    turn.end ??= end;
    if (isOver(turn)) Queue.offerUnsafe(jobs, logTurn(turn));
    checkIdle();
  };

  const addTurn = (request: OwedRequest) => {
    const { direct, messageId, note, number, speechEndedAt, text } = request;
    const added: StreamingVoiceTurn = {
      messageId,
      number,
      speechEndedAt,
      text,
      note,
      direct,
      heard: new Set(request.heard),
      // The call that lost its connection can still be sending the user's last words.
      skipped: request.skipped ?? new Map(),
      isAnswer: direct.confirmation === undefined,
      presented: request.presented === true,
      silenced: false,
      onSilenced: () => {
        added.end = "interrupted";
        settle(added);
      },
      onPlayed: (messageId) => added.heard.add(messageId),
      onStarted: (at) => {
        added.firstAudioAt ??= at;
      },
    };
    turns.set(messageId, added);
    return added;
  };

  /* A step of traced operations. */
  const announce = Effect.fnUntraced(function* (
    text: string,
    owner: ReplyOwner = { silenced: false },
    messageId?: MessageId,
  ) {
    const reply = yield* output.begin(owner, messageId);
    reply.write(text);
    reply.end();
    return reply;
  });

  const threadName = threads.getThreadRecords(threadId, []).pipe(
    Effect.map(({ thread }) => thread.title),
    Effect.orElseSucceed(() => ""),
  );

  /* A step of traced operations. */
  const tell = Effect.fnUntraced(function* (notice: Notice, owner?: ReplyOwner) {
    const name = nameAloud(yield* threadName);
    const text = isHere() ? NOTICES[notice] : NOTICES_ELSEWHERE[notice](name);
    if (notice === "failed" || notice === "rateLimited" || notice === "unsent")
      output.send({ type: "error", message: text });
    const reply = yield* announce(text, owner);
    for (const other of notices.keys())
      if (Deferred.isDoneUnsafe(other.outcome)) notices.delete(other);
    notices.set(reply, notice);
  });

  /* Untraced: one per update of streamed text. */
  const hear = Effect.fnUntraced(function* (
    track: RunTrack,
    item: AssistantItem,
    /** What it answers, for a message that is new to this call. */
    answers = track.turn,
  ) {
    let message = track.messages.get(item.messageId);
    if (message === undefined) {
      // The agent begins by saying what it is about to do. Later notes are for those who read along.
      const isNote =
        item.delivery === "async" || (item.phase === "commentary" && track.messages.size > 0);
      message = newMessage(item, isNote ? undefined : answers, {
        done: answers?.heard.has(item.messageId) === true,
        waiting: track.typed.size > 0,
      });
      track.messages.set(item.messageId, message);
    }
    message.item = item;
    const { filter, turn } = message;
    if (turn === undefined || turn.silenced || message.done || message.waiting) return;
    if (!isFollowed(turn)) return;
    const text = item.text.trimStart();
    if (text.startsWith(BROWSER_COMPLETE)) return;
    if (item.streaming && BROWSER_COMPLETE.startsWith(text)) return;
    const now = yield* Clock.currentTimeMillis;
    turn.firstTextAt ??= now;
    // What was said cannot be taken back, so only text that goes on from it is spoken.
    let said = "";
    if (extendsPrefix(text, message.text)) {
      said = filter.push(text.slice(message.text.length));
      message.text = text;
    }
    if (!item.streaming) said += filter.end();
    if (said.trim() !== "") {
      turn.firstSentenceAt ??= now;
      message.spoken = true;
      message.speech = message.reply ??= yield* speakFor(turn, item.messageId);
      message.reply.write(said);
      const { movedBy } = position;
      if (movedBy?.messageId === turn.messageId) movedBy.confirmed = true;
    }
    if (item.streaming) return;
    message.done = true;
    message.reply?.end();
  });

  /* Runs for every spoken message of a turn. */
  const speakFor = Effect.fnUntraced(function* (turn: StreamingVoiceTurn, messageId: MessageId) {
    // The client looks for the row on the thread the call is on.
    const reply = yield* output.begin(turn, isHere() ? messageId : undefined);
    openReplies.set(reply, turn);
    yield* Deferred.await(reply.outcome).pipe(
      Effect.andThen((outcome) =>
        Effect.sync(() => {
          const owner = openReplies.get(reply);
          openReplies.delete(reply);
          if (outcome === "failed" && owner !== undefined) owner.speechFailed = true;
          if (outcome === "played" && owner?.direct.confirmation === undefined)
            owner?.heard.add(messageId);
          if (owner !== undefined) settle(owner);
        }),
      ),
      Effect.forkIn(scope),
    );
    return reply;
  });

  /* Runs for the few messages that a late report concerns. */
  const giveMessage = Effect.fnUntraced(function* (
    track: RunTrack,
    message: SpokenMessage,
    turn: StreamingVoiceTurn | undefined,
  ) {
    const { item, reply, turn: previous } = message;
    if (previous === turn) return;
    if (previous === undefined || previous.silenced) {
      if (turn === undefined) return;
      // It was not spoken, or only up to an interruption that was not about it.
      track.messages.delete(item.messageId);
      return yield* hear(track, item, turn);
    }
    message.turn = turn;
    if (reply === undefined || !openReplies.has(reply)) return;
    if (turn === undefined) openReplies.delete(reply);
    else openReplies.set(reply, turn);
    if (turn === undefined) reply.cancel();
    else reply.giveTo(turn);
    settle(previous);
  });

  const readItems = Effect.fn("StreamingVoice.readItems")(function* (runId: RunId) {
    const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
      turnItemRunIds: [runId],
      turnItemTypes: ["user_message", "assistant_message"],
    });
    return turnItems.toSorted((left, right) => left.ordinal - right.ordinal);
  });

  /** A request of a call that a server restart ended, whose run T3 goes on with. */
  const recall = Effect.fn("StreamingVoice.recall")(function* (messageId: MessageId) {
    const lost = input.forgottenCallId;
    if (lost === undefined) return undefined;
    if (!isLiveVoiceMessageId(messageId) || !messageId.includes(`:${lost}:`)) return undefined;
    const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
      messageIds: [messageId],
    });
    if (messages[0] === undefined) return undefined;
    const { createdAt, text } = messages[0];
    const speechEndedAt = millis(createdAt);
    return addTurn({
      number: Number(messageId.slice(messageId.lastIndexOf(":") + 1)),
      messageId,
      text,
      speechEndedAt,
      direct: {},
    });
  });

  /**
   * What a run answers, also when it goes on with one that a restart cut or that was stopped for
   * safety. Untraced: looked up for every update of streamed text.
   */
  const trackOf: (runId: RunId) => Effect.Effect<RunTrack, Orchestrator.OrchestratorV2Error> =
    Effect.fnUntraced(function* (runId) {
      const known = tracks.get(runId);
      if (known !== undefined) return known;
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
      const run = runs[0];
      const source = run?.restartContinuationOfRunId ?? run?.safeguardsContinuationOfRunId;
      const startedFor =
        run === undefined
          ? undefined
          : (turns.get(run.userMessageId) ??
            (yield* recall(run.userMessageId)) ??
            (source === undefined ? undefined : (yield* trackOf(source)).turn));
      const track: RunTrack = {
        turn: startedFor,
        startedFor,
        taken: new Set(startedFor === undefined ? [] : [startedFor]),
        read: new Set(),
        lastSentAt: 0,
        typed: new Set(),
        messages: new Map(),
        model: run?.modelSelection.model,
        run: undefined,
        concluded: false,
        toldFailure: false,
      };
      // What was steered into it before this call began to follow it.
      for (const item of run === undefined ? [] : yield* readItems(runId)) {
        if (item.type !== "user_message" || item.status !== "completed") continue;
        track.read.add(item.messageId);
        track.lastSentAt = millis(item.startedAt);
        track.turn = item.messageId === run?.userMessageId ? startedFor : turns.get(item.messageId);
        if (track.turn !== undefined) track.taken.add(track.turn);
      }
      if (run !== undefined) tracks.set(runId, track);
      return track;
    });

  const tellFailure = Effect.fnUntraced(function* (track: RunTrack, run: OrchestrationV2Run) {
    if (track.toldFailure) return;
    track.toldFailure = true;
    const limit = yield* liveVoiceLimitOutcome(threads, run);
    if (limit !== "recovering") yield* tell(limit === "limited" ? "rateLimited" : "failed");
  });

  /** Keeps what a run wrote that nobody asked for, if it is about work handed to others. */
  const keepNews = Effect.fn("StreamingVoice.keepNews")(function* (run: OrchestrationV2Run) {
    const { messages, turnItems } = yield* threads.getThreadRecords(
      threadId,
      ["messages", "turnItems"],
      {
        messageRunIds: [run.id],
        turnItemRunIds: [run.id],
        turnItemTypes: ["assistant_message"],
      },
    );
    const prompt = messages.find(({ id }) => id === run.userMessageId);
    if (prompt === undefined || !isTaskReport(prompt)) return;
    // What the user typed into it is answered in the thread.
    if (messages.some(({ createdBy }) => createdBy === "user")) return;
    const answer = finalAnswer(messages, turnItems);
    if (answer === undefined || !isHere()) return;
    const filter = makeSpokenTextFilter();
    const said = filter.push(answer.text) + filter.end();
    if (said.trim() === "") return;
    if (news !== undefined) logNews(news, "replaced");
    news = { runId: run.id, messageId: answer.id, text: boundSpeech(said) };
  });

  const logNews = ({ runId }: TaskNews, status: "spoken" | "replaced") =>
    Queue.offerUnsafe(
      jobs,
      Effect.logInfo("streaming_voice.task_news", { callId, threadId, runId, status }),
    );

  /** Says how a run ended to those of its requests that still wait for an answer. */
  const concludeRun = Effect.fn("StreamingVoice.concludeRun")(function* (
    track: RunTrack,
    run: OrchestrationV2Run,
  ) {
    const { messages, startedFor, taken, typed } = track;
    track.concluded = true;
    typed.clear();
    if (run.status === "completed" && taken.size === 0) return yield* keepNews(run);
    if (run.status === "completed") {
      // What this call missed answers the prompt that the thread shows above it.
      let answers = startedFor;
      for (const item of yield* readItems(run.id)) {
        if (item.type === "user_message" && item.status === "completed") {
          answers = item.messageId === run.userMessageId ? startedFor : turns.get(item.messageId);
          if (answers !== undefined) taken.add(answers);
        } else if (item.type === "assistant_message") {
          const message = messages.get(item.messageId);
          if (message?.waiting === true) {
            message.waiting = false;
            if (message.turn !== undefined) message.turn = answers;
          }
          yield* hear(track, { ...item, streaming: false }, answers);
        }
      }
    }
    for (const { reply } of messages.values()) reply?.end();
    const waiting = Array.from(taken).filter((turn) => turn.end === undefined);
    if (waiting.length > 0 && !waiting.some(isFollowed))
      return yield* concludeElsewhere(track, run, waiting);
    const latest = latestTurn();
    // An interruption silences the answer, but the user still has to know that there is none.
    const isLatest = latest !== undefined && latest.silenced && taken.has(latest);
    if (run.status === "failed" && (waiting.length > 0 || isLatest)) {
      yield* tellFailure(track, run);
    }
    if (waiting.length === 0) return;
    const { movedBy } = position;
    const mover = waiting.find((turn) => turn.messageId === movedBy?.messageId);
    if (run.status === "completed" && mover !== undefined && movedBy?.confirmed === false) {
      movedBy.confirmed = true;
      yield* announce(movedBy.confirmation, mover);
      for (const turn of waiting) settle(turn, run.status);
      return;
    }
    const spoken = new Set(
      Array.from(messages.values()).flatMap((message) =>
        message.spoken && message.turn !== undefined ? [message.turn] : [],
      ),
    );
    const unheard = waiting.filter(
      (turn) => turn.heard.size === 0 && !spoken.has(turn) && turn.presented !== true,
    );
    if (run.status === "completed" && unheard[0] !== undefined)
      // A presentation of its answer can still be about to begin, which then takes this back.
      yield* tell("silent", unheard[0]);
    // A provider can stop a turn to take the next request.
    else if (run.status === "interrupted" && unheard.some((turn) => turn === latest))
      yield* tell("stopped");
    for (const turn of waiting) settle(turn, run.status);
  });

  /** Says what became of a run on a thread that the call has left: its last word, and only once. */
  const concludeElsewhere = Effect.fn("StreamingVoice.concludeElsewhere")(function* (
    track: RunTrack,
    run: OrchestrationV2Run,
    waiting: ReadonlyArray<StreamingVoiceTurn>,
  ) {
    const turn = waiting.at(-1)!;
    const answers = Array.from(track.messages.values()).filter(
      ({ item, turn }) =>
        turn !== undefined &&
        item.text.trim() !== "" &&
        !item.text.trimStart().startsWith(BROWSER_COMPLETE),
    );
    const answer = answers.findLast(({ item }) => item.phase === "final_answer") ?? answers.at(-1);
    if (run.status === "failed") {
      yield* tellFailure(track, run);
    } else if (run.status === "interrupted") {
      // A provider can stop a turn to take the next request.
      if (waiting.some((other) => other === latestTurn())) yield* tell("stopped");
    } else if (run.status === "completed" && turn.presented !== true && answer?.done !== true) {
      const filter = makeSpokenTextFilter();
      const said = answer === undefined ? "" : filter.push(answer.item.text) + filter.end();
      if (answer === undefined || said.trim() === "") yield* tell("silent", turn);
      else {
        answer.done = true;
        const text = describeElsewhere(yield* threadName, said);
        const reply = (answer.speech = yield* speakFor(turn, answer.item.messageId));
        reply.write(text);
        reply.end();
      }
    }
    for (const other of waiting) settle(other, run.status);
  });
  const latestTurn = () => Array.from(turns.values()).at(-1);

  /** The agent has read a prompt, so what it writes from now on answers that. */
  const readPrompt = Effect.fn("StreamingVoice.readPrompt")(function* (prompt: {
    readonly messageId: MessageId;
    readonly runId: RunId;
    readonly sentAt: number;
    /** False if the report can come late, when the answer has begun already. */
    readonly exact: boolean;
  }) {
    const { exact, messageId, runId, sentAt } = prompt;
    const track = yield* trackOf(runId);
    if (track.read.has(messageId)) return;
    track.read.add(messageId);
    if (!exact && sentAt < track.lastSentAt) return yield* settleTyped(track, messageId);
    track.lastSentAt = sentAt;
    const turn = turns.get(messageId);
    track.turn = turn;
    if (turn !== undefined) {
      for (const other of track.taken) settle(other, "joined");
      track.taken.add(turn);
    }
    if (!exact)
      for (const message of Array.from(track.messages.values()))
        if (millis(message.item.startedAt) >= sentAt) yield* giveMessage(track, message, turn);
    yield* settleTyped(track, messageId);
    if (track.run !== undefined) yield* concludeRun(track, track.run);
  });

  /** Speaks what waited for a typed message, unless it turned out to answer that. */
  const settleTyped = Effect.fn("StreamingVoice.settleTyped")(function* (
    track: RunTrack,
    messageId: MessageId,
  ) {
    if (!track.typed.delete(messageId) || track.typed.size > 0) return;
    for (const message of track.messages.values()) {
      if (!message.waiting) continue;
      message.waiting = false;
      yield* hear(track, message.item);
    }
  });

  /** Follows a message that was sent into a running turn, by voice or by hand. */
  const expectPrompt = Effect.fn("StreamingVoice.expectPrompt")(function* (
    messageId: MessageId,
    runId: RunId,
  ) {
    const track = yield* trackOf(runId);
    if (!turns.has(messageId) && !track.read.has(messageId)) track.typed.add(messageId);
    yield* followPrompt(messageId, runId);
  });

  const findPrompt = Effect.fn("StreamingVoice.findPrompt")(function* (messageId: MessageId) {
    const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
      firstUserMessageItemForMessageId: messageId,
    });
    return turnItems[0];
  });

  /** Waits until a run took a prompt or refused it. Providers that report reads tell sooner. */
  const followPrompt = Effect.fn("StreamingVoice.followPrompt")(
    function* (messageId: MessageId, runId: RunId) {
      yield* threads.awaitActiveSteerDelivery(threadId, { messageId, runId });
      const item = yield* findPrompt(messageId);
      const delivery =
        item?.runId === runId
          ? (yield* threads.getSteerDeliveries(threadId, [item])).get(messageId)
          : "undelivered";
      if (delivery === "read" && item !== undefined)
        yield* inOrder(
          readPrompt({ messageId, runId, sentAt: millis(item.startedAt), exact: false }),
        );
      if (delivery === "undelivered") {
        // It gets a run of its own.
        const track = tracks.get(runId);
        if (track === undefined) return;
        const turn = turns.get(messageId);
        if (turn !== undefined && track.turn === turn) track.turn = undefined;
        yield* inOrder(settleTyped(track, messageId));
      }
    },
    Effect.catchCause(warn("Streaming voice lost track of a request.")),
    Effect.forkIn(scope),
    Effect.asVoid,
  );

  /** Finds the run that a request sits on now. */
  const placeOf = Effect.fn("StreamingVoice.placeOf")(function* (messageId: MessageId) {
    const { messages, runs } = yield* threads.getThreadRecords(threadId, ["messages", "runs"], {
      messageIds: [messageId],
      runForMessageId: messageId,
    });
    return runs.find(({ id }) => id === messages[0]?.runId);
  });

  const endRun: (run: OrchestrationV2Run) => Effect.Effect<void> = Effect.fn(
    "StreamingVoice.endRun",
  )(
    function* (run) {
      if (!ThreadManagementService.isTerminalRunStatus(run.status)) return;
      const track = yield* trackOf(run.id);
      if (track.run !== undefined) return;
      // Send now moves a queued message into the running turn.
      if (cancelledBeforeStart(run) && (yield* placeOf(run.userMessageId))?.id !== run.id) return;
      track.run = run;
      track.model = run.modelSelection.model;
      if (run.status === "completed" || track.taken.size === 0)
        return yield* concludeRun(track, run);
      // T3 can go on with a run that was cut, in a new one, and then this is not its end.
      yield* threads
        .waitForThread({ projectId, threadId, runId: run.id, timeoutMs: CONTINUATION_WAIT_MS })
        .pipe(
          Effect.flatMap(({ run: last }) =>
            inOrder(last === null || last.id === run.id ? concludeRun(track, run) : endRun(last)),
          ),
          Effect.catchCause(warn("Streaming voice could not follow a turn.")),
          Effect.forkIn(scope),
        );
    },
    Effect.catchCause(warn("Streaming voice could not follow a turn.")),
  );

  /** Some providers finish a message only when the next one begins, and replies play in order. */
  const endReplies = ({ messages }: RunTrack) => {
    for (const message of messages.values()) {
      message.reply?.end();
      message.reply = undefined;
    }
  };

  const openRequests = threads
    .getThreadRecords(threadId, ["runtimeRequests"], { runtimeRequestStatuses: ["pending"] })
    .pipe(Effect.map(({ runtimeRequests }) => runtimeRequests));

  /** Says once that a run waits for the user. */
  const askUser = Effect.fn("StreamingVoice.askUser")(function* (
    { id, kind, status }: OrchestrationV2RuntimeRequest,
    runId: RunId | undefined,
  ) {
    if (status !== "pending" || kind === "dynamic_tool_call" || asked.has(id)) return;
    const track =
      runId === undefined
        ? Array.from(tracks.values()).findLast(({ run }) => run === undefined)
        : yield* trackOf(runId);
    if (track?.turn === undefined) return;
    asked.add(id);
    const notice = kind === "user_input" ? "question" : "approval";
    // One of them speaks for all that come while it is said.
    for (const [reply, other] of notices)
      if (other === notice && !Deferred.isDoneUnsafe(reply.outcome)) return;
    // It can have been answered since, also on another device.
    if (!(yield* openRequests).some((request) => request.id === id)) return;
    endReplies(track);
    yield* tell(notice);
  });

  /** Asks for what a run has been waiting for since before this call followed it. */
  const askEarlier = Effect.fn("StreamingVoice.askEarlier")(function* (runId: RunId) {
    const runtimeRequests = yield* openRequests;
    if (runtimeRequests.length === 0) return;
    const { nodes } = yield* threads.getThreadRecords(threadId, ["nodes"], {
      nodeIds: runtimeRequests.map(({ nodeId }) => nodeId),
    });
    const nodesOfRun = new Set(nodes.flatMap((node) => (node.runId === runId ? [node.id] : [])));
    for (const request of runtimeRequests)
      if (nodesOfRun.has(request.nodeId)) yield* askUser(request, runId);
  });

  const handleProviderEvent = Effect.fnUntraced(function* (
    event: ProviderAdapter.ProviderAdapterEvent,
  ) {
    if (event.type === "steer.updated") {
      if (event.status !== "completed") return;
      const { messageId, runId } = event;
      const item = yield* findPrompt(messageId);
      // A finished task or another notice does not change what the agent answers.
      if (item === undefined) return;
      const sentAt = millis(item.startedAt);
      return yield* readPrompt({ messageId, runId, sentAt, exact: event.atPromptStart === true });
    }
    if (event.type !== "turn_item.updated") return;
    const { turnItem } = event;
    if (turnItem.type !== "assistant_message" || turnItem.runId === null) return;
    const track = yield* trackOf(turnItem.runId);
    if (track.run === undefined) yield* hear(track, turnItem);
  });

  const concernsReplies = (event: ProviderAdapter.ProviderAdapterEvent) =>
    event.type === "steer.updated"
      ? event.threadId === threadId
      : event.type === "turn_item.updated" &&
        event.turnItem.type === "assistant_message" &&
        event.turnItem.threadId === threadId;

  const followSession = yield* makeSessionFollower({
    callId,
    threadId,
    accept: concernsReplies,
    onEvent: (event) => inOrder(handleProviderEvent(event)),
    warn,
  });

  const sayNews = Effect.fn("StreamingVoice.sayNews")(function* (told: TaskNews) {
    news = undefined;
    const onStarted = () => logNews(told, "spoken");
    const owner = { silenced: false, isAside: true, onStarted };
    const reply = (aside = yield* announce(told.text, owner, told.messageId));
    yield* Deferred.await(reply.outcome).pipe(
      Effect.andThen(
        Effect.sync(() => {
          // It gave way to something else and waits for the next silence.
          if (reply.state() === "unheard" && isHere()) news ??= told;
        }),
      ),
      Effect.forkIn(scope),
    );
  });

  /** Whether the agent is at work on something that was asked on this call. */
  const isWorkedOn = (turn: StreamingVoiceTurn) => {
    const track = Array.from(tracks.values()).findLast(({ taken }) => taken.has(turn));
    // The user can have typed into the run since.
    const isCurrent = track === undefined || (track.turn === turn && track.run === undefined);
    return isCurrent && turn.end === undefined;
  };

  /**
   * Runs each second that nobody has said anything. Task news waits for the answer that is due, but
   * not for a long one, and `isAwaited` tells of requests that are not turns yet.
   */
  const fillSilence = Effect.fnUntraced(
    function* (silence: {
      readonly seconds: number;
      readonly isAwaited: boolean;
      readonly repliesMuted: boolean;
      readonly isStillQuiet: () => boolean;
    }) {
      const { isAwaited, isStillQuiet, repliesMuted, seconds } = silence;
      const turn = Array.from(turns.values()).findLast(({ end }) => end === undefined);
      const isLong = seconds >= LONG_SILENCE_S;
      if (news !== undefined && (isLong || !(isAwaited || turn !== undefined)))
        return yield* sayNews(news);
      if (!isLong || repliesMuted || turn === undefined || turn.saidWorking) return;
      if (!isWorkedOn(turn) || (yield* openRequests).length > 0) return;
      if (!isWorkedOn(turn) || !isHere() || !isStillQuiet()) return;
      turn.saidWorking = true;
      aside = yield* announce(WORKING, { silenced: false, isAside: true });
    },
    Effect.catchCause(warn("Streaming voice could not fill a silence.")),
  );

  /** Split at the handoff so later sentences still get a voice, even within the same message. */
  const waitingAnswers = (text: string) => {
    const waiting: Array<() => void> = [];
    const ended = output.hasEnded();
    if ((!ended && openReplies.size === 0) || isLiveVoiceBackchannel(text)) return waiting;
    for (const { messages } of tracks.values()) {
      for (const message of messages.values()) {
        const { speech, turn, item } = message;
        if (speech === undefined || turn === undefined || turn.silenced || turn.presented) continue;
        // A dropped call can have closed its audio while the request was still being routed.
        const state = speech.state();
        if (state !== "waiting" && !(ended && state === "unheard")) continue;
        if (message.reply === speech) {
          speech.end();
          message.reply = undefined;
        }
        const through = message.text.length;
        waiting.push(() => {
          if (message.speech === speech) message.speech = undefined;
          turn.skipped.set(item.messageId, through);
          speech.cancel();
        });
      }
    }
    return waiting;
  };

  const send = Effect.fn("StreamingVoice.send")(function* (turn: StreamingVoiceTurn) {
    const { messageId, note, text } = turn;
    const callNote = yield* input.callNote;
    const commandId = CommandId.make(messageId);
    const { delivery } = yield* settings
      .sendWith((options) =>
        Effect.gen(function* () {
          const waiting = waitingAnswers(text);
          const notes = [spokenNote(waiting.length), note, callNote?.text].filter((note) => note);
          yield* handoffContext.set(messageId, notes.join("\n\n"));
          const sent = yield* threads.sendToThread({
            ...options,
            projectId,
            commandId,
            threadId,
            messageId,
            text,
            attachments: [],
            mode: "auto",
            createdBy: "user",
            creationSource: "web",
          });
          for (const skip of waiting) skip();
          return sent;
        }),
      )
      .pipe(Effect.onError(() => Effect.sync(() => callNote?.giveBack())));
    turn.sentAt = yield* Clock.currentTimeMillis;
    turn.delivery = delivery;
  });

  const sayConfirmation = Effect.fn("StreamingVoice.sayConfirmation")(function* (
    turn: StreamingVoiceTurn,
    words: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    turn.firstTextAt ??= now;
    turn.firstSentenceAt ??= now;
    const messageId = confirmationId(turn);
    turn.heard.delete(messageId);
    const reply = yield* speakFor(turn, messageId);
    reply.write(words);
    reply.end();
    settle(turn, "direct");
  });

  /** Goes on with a request of an earlier call, wherever its run is by now. */
  const resume = Effect.fn("StreamingVoice.resume")(function* (turn: StreamingVoiceTurn) {
    const { direct, messageId } = turn;
    if (direct.confirmation !== undefined) return yield* sayConfirmation(turn, direct.confirmation);
    yield* placeOf(messageId).pipe(
      Effect.flatMap((run) => {
        if (run === undefined) {
          // That call could not send it, and could not say so anymore.
          settle(turn, "not_sent");
          return tell("unsent");
        }
        return inOrder(
          Effect.gen(function* () {
            if (run.userMessageId !== messageId) yield* followPrompt(messageId, run.id);
            yield* endRun(run);
            if (!ThreadManagementService.isTerminalRunStatus(run.status)) yield* askEarlier(run.id);
          }),
        ).pipe(Effect.asVoid);
      }),
      Effect.catchCause(warn("Streaming voice could not resume a request.")),
    );
  });

  /**
   * The call goes on on another thread, which is where it is by now. What is being said here stops,
   * and is said later unless the user has heard it or talked over it. What the runs still owe is said
   * when they are over, also if the user talked over their progress to ask for the move.
   */
  const leave = () => {
    news = undefined;
    aside?.cancel();
    for (const { concluded, messages, taken } of tracks.values()) {
      for (const [messageId, message] of messages) {
        const { done, item, speech, turn, waiting } = message;
        if (turn === undefined) continue;
        const state = speech?.state();
        const wasCut = state === "waiting" || state === "playing" || state === "unheard";
        // The agent that moved the call has nothing to add to what it wrote before that.
        if (isFollowed(turn) && (state === "playing" || state === "interrupted"))
          message.done = true;
        else if (!done || wasCut)
          messages.set(messageId, newMessage(item, turn, { done: false, waiting }));
      }
      const last = Array.from(messages.values()).findLast(({ turn }) => turn !== undefined);
      for (const turn of taken) {
        const isOwed = concluded
          ? turn.end === "completed" && !turn.silenced && last?.turn === turn && !last.done
          : turn.end === "interrupted";
        if (!isOwed) continue;
        turn.end = undefined;
        turn.silenced = false;
      }
    }
    // What the call itself said was about this thread.
    for (const turn of turns.values()) {
      if (turn.direct.confirmation === undefined) continue;
      turn.end ??= "moved";
      turn.silenced = true;
    }
    unsaidNotices = Array.from(notices).flatMap(([reply, notice]) =>
      Deferred.isDoneUnsafe(reply.outcome) ? [] : [notice],
    );
    const saying = [...openReplies.keys(), ...notices.keys()];
    openReplies.clear();
    notices.clear();
    for (const reply of saying) reply.cancel();
  };

  /** Says what can be said now that the call has moved. The latest is news, and the rest is not. */
  const catchUp = Effect.fn("StreamingVoice.catchUp")(function* () {
    const unsaid = unsaidNotices;
    unsaidNotices = [];
    for (const notice of unsaid) yield* tell(notice);
    for (const track of Array.from(tracks.values())) {
      if (track.concluded) {
        if (track.run !== undefined && Array.from(track.taken).some(({ end }) => end === undefined))
          yield* concludeRun(track, track.run);
        continue;
      }
      if (track.run !== undefined) continue;
      const waiting = Array.from(track.messages.values()).filter(
        ({ done, turn }) => turn !== undefined && !done && isFollowed(turn),
      );
      const latest = waiting.pop();
      for (const message of waiting) message.done = true;
      if (latest !== undefined) yield* hear(track, latest.item);
    }
    checkIdle();
  });

  const followStored = (
    eventType: OrchestrationV2DomainEvent["type"],
    handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<unknown>,
  ) =>
    threads
      .streamStoredEventsFrom({ threadId, afterSequence: input.afterSequence, eventType })
      .pipe(
        Stream.runForEach(({ event }) => handle(event)),
        Effect.catchCause(warn("Streaming voice stopped following its thread.")),
        Effect.forkIn(scope),
      );
  const owed = input.owed.map((request) => addTurn(request));
  yield* Queue.take(jobs).pipe(Effect.flatten, Effect.forever, Effect.forkIn(scope));
  yield* followStored("provider-session.attached", (event) =>
    event.type === "provider-session.attached"
      ? followSession(event.payload.id).pipe(
          Effect.catchCause(warn("Streaming voice could not follow a session.")),
        )
      : Effect.void,
  );
  yield* followStored("run.updated", (event) =>
    event.type === "run.updated"
      ? Effect.andThen(
          inOrder(endRun(event.payload)),
          ThreadManagementService.isTerminalRunStatus(event.payload.status)
            ? settings.retryModes
            : Effect.void,
        )
      : Effect.void,
  );
  // Also what the user types into a turn, which this call has to stop reading out.
  yield* followStored("turn-item.updated", (event) =>
    event.type === "turn-item.updated" &&
    event.payload.type === "user_message" &&
    event.payload.runId !== null &&
    (event.payload.inputIntent === "steer" ||
      event.payload.inputIntent === "promoted_queued_to_steer")
      ? inOrder(expectPrompt(event.payload.messageId, event.payload.runId))
      : Effect.void,
  );
  yield* followStored("runtime-request.updated", (event) =>
    event.type === "runtime-request.updated"
      ? inOrder(askUser(event.payload, event.runId))
      : Effect.void,
  );
  const { providerSessions } = yield* threads.getThreadRecords(threadId, ["providerSessions"]);
  yield* Effect.forEach(providerSessions, ({ id }) => followSession(id), { discard: true });
  yield* Effect.addFinalizer(() =>
    Deferred.succeed(closed, undefined).pipe(
      Effect.andThen(Effect.forEach(turns.values(), logTurn, { discard: true })),
    ),
  );

  return {
    /** Asks the thread's agent, or says why that failed. Returns whether it was sent. */
    send: (request: SpokenRequest) => {
      const turn = addTurn(request);
      return send(turn).pipe(
        Effect.as(true),
        Effect.catchCause(
          Effect.fnUntraced(function* (cause) {
            if (Cause.hasInterruptsOnly(cause)) return false;
            yield* warn("Streaming voice could not send a request.")(cause);
            const error = Cause.squash(cause);
            if (isLiveVoiceRpcError(error) && isHere()) {
              output.send({ type: "error", message: error.message });
              yield* announce(error.message);
            } else yield* tell("unsent");
            settle(turn, "not_sent");
            return false;
          }),
        ),
      );
    },
    /** Says what the call itself has to say to a request, unless it has moved on by then. */
    confirm: (request: SpokenRequest) =>
      Effect.suspend(() =>
        isHere()
          ? sayConfirmation(addTurn(request), request.direct.confirmation ?? "")
          : Effect.void,
      ),
    /** What earlier calls asked here, for `resume`. */
    owed,
    resume,
    leave,
    hasAsked: (messageId: MessageId | undefined) => messageId !== undefined && turns.has(messageId),
    /** The call is back, and answers are said as they are written again. */
    comeBack: settings.forget,
    catchUp: Effect.suspend(() => inOrder(catchUp())),
    fillSilence,
    betweenWrites: settings.betweenWrites,
    isIdle,
    openCount: () => Array.from(turns.values()).filter(({ end }) => end === undefined).length,
    /** Requests whose answer the user has not heard whole and did not interrupt. */
    unanswered: () =>
      Array.from(turns.values()).filter(
        (turn) =>
          !turn.silenced &&
          (turn.direct.confirmation === undefined
            ? !isOver(turn)
            : !turn.heard.has(confirmationId(turn))),
      ),
    configure: settings.configure,
    picks: settings.picks,
    /** The request that a run answers now, for a presentation that is its answer. */
    requestOf: Effect.fn("StreamingVoice.requestOf")(function* (runId: RunId) {
      const found = yield* Deferred.make<StreamingVoiceTurn | undefined>();
      yield* inOrder(
        trackOf(runId).pipe(
          Effect.map((track) => {
            endReplies(track);
            return track.turn;
          }),
          Effect.orElseSucceed(() => undefined),
          Effect.flatMap((turn) => Deferred.succeed(found, turn)),
          Effect.asVoid,
        ),
      );
      return yield* Effect.raceFirst(Deferred.await(found), Deferred.await(closed));
    }),
  };
});

export type StreamingVoiceTurns = Effect.Success<ReturnType<typeof makeStreamingVoiceTurns>>;
