import {
  CommandId,
  MessageId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  liveVoiceHandoffMessageId,
  type LiveVoiceHandoffConfig,
} from "@t3tools/contracts/liveVoice";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { isLiveVoiceBackchannel } from "@t3tools/shared/liveVoiceText";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { extendsPrefix } from "../../orchestration-v2/assistantStreaming.ts";
import type * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { cancelledBeforeStart } from "../../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as LiveVoiceHandoffContext from "../LiveVoiceHandoffContext.ts";
import { makeLiveVoiceRouter } from "../liveVoiceRouter.ts";
import { makeSpokenTextFilter, type SpokenTextFilter } from "./spokenText.ts";
import { makeSessionFollower } from "./streamingVoiceSessions.ts";
import { makeStreamingVoiceSettings } from "./streamingVoiceSettings.ts";
import type { ReplyOwner, ReplyWriter, StreamingVoiceOutput } from "./streamingVoiceOutput.ts";

/** Adds what this engine needs to the note that every spoken request already carries. */
const SPOKEN_NOTE =
  "[The user is talking to you on a live voice call and hears each sentence as you write it. Answer at once and briefly, in plain spoken sentences without markdown, lists or code.]";

const NOTICES = {
  unsent: "Sorry, that did not reach the thread. Please say it again.",
  failed: "Sorry, that request failed. The details are in the thread. You can ask again.",
  stopped: "That request was stopped.",
  silent: "That is done. The details are in the thread.",
  approval: "I need your approval in the thread before I can go on.",
  question: "I have a question for you. Please answer it in the thread.",
} as const;

/** How long a run that was cut can wait for the one that goes on with it, as on a Codex call. */
const CONTINUATION_WAIT_MS = 30 * 60 * 1_000;

/** More than anyone leaves unanswered by talking on. */
const MAX_WAITING_REQUESTS = 100;
const ROUTING_TIMEOUT_MS = 600;

/** OpenAI's Computer Use plugin has agents send this as a message of its own. It is a signal. */
const BROWSER_COMPLETE = "::browser-complete{";

type AssistantItem = Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }>;

/** Something the user said, and the message it is saved as if it asks for something. */
export interface SpokenRequest {
  readonly number: number;
  readonly messageId: MessageId;
  readonly text: string;
  readonly speechEndedAt: number;
}

/** One thing the user asked for, and the speech that answers it. */
export interface StreamingVoiceTurn extends SpokenRequest, ReplyOwner {
  /** Messages the user has heard whole. */
  readonly heard: Set<MessageId>;
  sentAt?: number;
  firstTextAt?: number;
  firstSentenceAt?: number;
  firstAudioAt?: number;
  readonly routing: {
    readonly enabled: boolean;
    /** Undefined before routing, null for the agent, or the direct confirmation to replay. */
    confirmation?: string | null;
  };
  delivery?: ThreadManagementService.ThreadManagementSendResult["delivery"];
  /** Why it ended. Its last reply can still be playing. */
  end?: string | undefined;
  logged?: true;
}

/** What the last call on a thread left for the next one. */
export interface OwedTurns {
  readonly turns: ReadonlyArray<StreamingVoiceTurn>;
  /** Whether that call was cut off and this one goes on with it, so that it may still send. */
  readonly maySend: boolean;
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
  /** Set once it has ended. */
  run: OrchestrationV2Run | undefined;
  /** Whether the user was told that it failed. */
  toldFailure: boolean;
}

const millis = (at: DateTime.Utc | null): number => (at === null ? 0 : DateTime.toEpochMillis(at));

/**
 * Sends what the user says to the thread and speaks the answers. An interruption silences a request
 * but not its run: as on a Codex call, the thread goes on working, and new words join that work.
 */
export const makeStreamingVoiceTurns = Effect.fn("StreamingVoice.makeTurns")(function* (input: {
  readonly callId: string;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly afterSequence: number;
  readonly pickedAfter: number;
  readonly runConfig: LiveVoiceHandoffConfig | undefined;
  readonly owed: OwedTurns | undefined;
  /** The call this one goes on with, if the server lost all it knew of it in a restart. */
  readonly forgottenCallId: string | undefined;
  readonly output: StreamingVoiceOutput;
  readonly requestScope: Scope.Scope;
  readonly previousRequests: Effect.Effect<void>;
  readonly presentationNote: Effect.Effect<string | undefined>;
  /** Called once more requests wait than this call will ever get answered. */
  readonly onOverload: () => void;
}) {
  const { callId, output, projectId, threadId } = input;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const handoffContext = yield* LiveVoiceHandoffContext.LiveVoiceHandoffContext;
  const routeRequest = yield* makeLiveVoiceRouter;
  const scope = yield* Effect.scope;
  const turns = new Map<MessageId, StreamingVoiceTurn>();
  const tracks = new Map<RunId, RunTrack>();
  /** Whose answer each reply that is not over yet is part of. */
  const openReplies = new Map<ReplyWriter, StreamingVoiceTurn>();
  /** Everything that happens to a turn, one at a time. */
  const jobs = yield* Queue.unbounded<Effect.Effect<void>>();
  const asks = yield* Queue.unbounded<Effect.Effect<void>, Cause.Done>();
  const ending = yield* Deferred.make<"stopped">();
  const stopped = () => Deferred.isDoneUnsafe(ending);
  const closed = yield* Deferred.make<undefined>();
  let requested = 0;
  let userNotice: ReplyWriter | undefined;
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

  const settings = yield* makeStreamingVoiceSettings({ ...input, warn });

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
        turn: turn.number,
        delivery: turn.delivery ?? null,
        end: turn.end ?? "call_ended",
        speechEndToSentMs: since(turn.sentAt),
        speechEndToFirstTextMs: since(turn.firstTextAt),
        speechEndToFirstSentenceMs: since(turn.firstSentenceAt),
        speechEndToFirstAudioMs: since(turn.firstAudioAt),
      });
    });
  const isOver = (turn: StreamingVoiceTurn) =>
    turn.end !== undefined && !Array.from(openReplies.values()).includes(turn);
  const settle = (turn: StreamingVoiceTurn, end?: string) => {
    turn.end ??= end;
    if (isOver(turn)) Queue.offerUnsafe(jobs, logTurn(turn));
  };

  const addTurn = (request: SpokenRequest, earlier?: StreamingVoiceTurn, shouldRoute = false) => {
    const { messageId, number, speechEndedAt, text } = request;
    const added: StreamingVoiceTurn = {
      messageId,
      number,
      speechEndedAt,
      text,
      heard: new Set(earlier?.heard),
      routing: earlier?.routing ?? { enabled: shouldRoute },
      presented: earlier?.presented === true,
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
  ) {
    const reply = yield* output.begin(owner);
    reply.write(text);
    reply.end();
    return reply;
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
      // Progress notes, which a call does not read out either.
      const isNote = item.delivery === "async" || item.phase === "commentary";
      message = {
        item,
        turn: isNote ? undefined : answers,
        filter: makeSpokenTextFilter(),
        text: "",
        spoken: false,
        done: answers?.heard.has(item.messageId) === true,
        waiting: track.typed.size > 0,
        reply: undefined,
      };
      track.messages.set(item.messageId, message);
    }
    message.item = item;
    const { filter, turn } = message;
    if (turn === undefined || turn.silenced || message.done || message.waiting) return;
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
      message.reply ??= yield* speakFor(turn, item.messageId);
      message.reply.write(said);
    }
    if (item.streaming) return;
    message.done = true;
    message.reply?.end();
  });

  /* Runs for every spoken message of a turn. */
  const speakFor = Effect.fnUntraced(function* (turn: StreamingVoiceTurn, messageId: MessageId) {
    const reply = yield* output.begin(turn, messageId);
    openReplies.set(reply, turn);
    yield* Deferred.await(reply.outcome).pipe(
      Effect.andThen((outcome) =>
        Effect.sync(() => {
          const owner = openReplies.get(reply);
          openReplies.delete(reply);
          if (outcome === "played" && owner?.routing.confirmation == null)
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
    const prefix = liveVoiceHandoffMessageId(threadId, `${lost}:`);
    if (!messageId.startsWith(prefix)) return undefined;
    const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
      messageIds: [messageId],
    });
    if (messages[0] === undefined) return undefined;
    const { createdAt, text } = messages[0];
    const speechEndedAt = millis(createdAt);
    return addTurn({
      number: Number(messageId.slice(prefix.length)),
      messageId,
      text,
      speechEndedAt,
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
        run: undefined,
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

  /** Says how a run ended to those of its requests that still wait for an answer. */
  const concludeRun = Effect.fn("StreamingVoice.concludeRun")(function* (
    track: RunTrack,
    run: OrchestrationV2Run,
  ) {
    const { messages, startedFor, taken, typed } = track;
    typed.clear();
    if (run.status === "completed" && taken.size > 0) {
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
    const latest = latestTurn();
    // An interruption silences the answer, but the user still has to know that there is none.
    const isLatest = latest !== undefined && latest.silenced && taken.has(latest);
    if (run.status === "failed" && !track.toldFailure && (waiting.length > 0 || isLatest)) {
      track.toldFailure = true;
      output.send({ type: "error", message: NOTICES.failed });
      yield* announce(NOTICES.failed);
    }
    if (waiting.length === 0) return;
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
      yield* announce(NOTICES.silent, unheard[0]);
    // A provider can stop a turn to take the next request.
    else if (run.status === "interrupted" && unheard.some((turn) => turn === latest))
      yield* announce(NOTICES.stopped);
    for (const turn of waiting) settle(turn, run.status);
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

  const askUser = Effect.fn("StreamingVoice.askUser")(function* (
    event: Extract<OrchestrationV2DomainEvent, { readonly type: "runtime-request.updated" }>,
  ) {
    const { kind, status } = event.payload;
    if (status !== "pending" || kind === "dynamic_tool_call") return;
    const track =
      event.runId === undefined
        ? Array.from(tracks.values()).findLast(({ run }) => run === undefined)
        : yield* trackOf(event.runId);
    if (track?.turn === undefined) return;
    if (userNotice !== undefined && !Deferred.isDoneUnsafe(userNotice.outcome)) return;
    endReplies(track);
    userNotice = yield* announce(kind === "user_input" ? NOTICES.question : NOTICES.approval);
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

  const send = Effect.fn("StreamingVoice.send")(function* (turn: StreamingVoiceTurn) {
    const { messageId, text } = turn;
    const presentation = yield* input.presentationNote;
    yield* handoffContext.set(
      messageId,
      presentation === undefined ? SPOKEN_NOTE : `${SPOKEN_NOTE}\n\n${presentation}`,
    );
    const commandId = CommandId.make(messageId);
    const { delivery } = yield* settings.sendWith((options) =>
      threads.sendToThread({
        ...options,
        projectId,
        commandId,
        threadId,
        messageId,
        text,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      }),
    );
    turn.sentAt = yield* Clock.currentTimeMillis;
    turn.delivery = delivery;
  });

  const confirmationId = (turn: StreamingVoiceTurn) =>
    MessageId.make(`${turn.messageId}:confirmation`);

  const saveTranscript = (messageId: MessageId, role: "user" | "assistant", text: string) =>
    threads
      .dispatch({
        type: "voice.transcript.append",
        commandId: CommandId.make(`${messageId}:transcript`),
        threadId,
        messageId,
        role,
        text,
      })
      .pipe(
        Effect.asVoid,
        Effect.catchCause(warn("Streaming voice could not save a transcript row.")),
      );

  const sayConfirmation = Effect.fn("StreamingVoice.sayConfirmation")(function* (
    turn: StreamingVoiceTurn,
    confirmation: string,
  ) {
    if (stopped()) return;
    const now = yield* Clock.currentTimeMillis;
    turn.firstTextAt ??= now;
    turn.firstSentenceAt ??= now;
    const messageId = confirmationId(turn);
    turn.heard.delete(messageId);
    const reply = yield* speakFor(turn, messageId);
    reply.write(confirmation);
    reply.end();
    settle(turn, "direct");
  });

  const route = Effect.fn("StreamingVoice.route")(function* (turn: StreamingVoiceTurn) {
    const started = yield* Clock.currentTimeMillis;
    const routed = stopped()
      ? "stopped"
      : yield* Effect.raceFirst(
          routeRequest({ threadId, request: turn.text, timeoutMs: ROUTING_TIMEOUT_MS }),
          Deferred.await(ending),
        );
    const elapsedMs = (yield* Clock.currentTimeMillis) - started;

    const action = routed === "stopped" ? undefined : routed.action;
    const stage = !stopped() && action?.kind === "stage" ? action : undefined;
    const applied = stage
      ? yield* stage.apply.pipe(
          Effect.result,
          Effect.catchDefect(() => Effect.undefined),
        )
      : undefined;
    const moved = applied?._tag === "Success";
    turn.routing.confirmation = moved && stage ? stage.confirmation : null;
    if (turn.routing.confirmation !== null) {
      yield* saveTranscript(turn.messageId, "user", turn.text);
      yield* saveTranscript(confirmationId(turn), "assistant", turn.routing.confirmation);
    }
    const status =
      stage !== undefined && !moved
        ? applied?._tag === "Failure" && applied.failure._tag === "StageChangedError"
          ? "stale_revision"
          : "stage_error"
        : routed === "stopped" || (stopped() && stage === undefined)
          ? "stopped"
          : routed.details.decisionsStatus;
    yield* Effect.logInfo("streaming_voice.handoff.routed", {
      callId,
      turn: turn.number,
      route: !moved ? "agent_only" : turn.routing.confirmation === null ? "both" : "stage_only",
      action: routed === "stopped" ? null : routed.details.selectedAction,
      status,
      elapsedMs,
    });
  });

  const ask = Effect.fn("StreamingVoice.ask")(function* (turn: StreamingVoiceTurn) {
    const fast = turn.routing.enabled;
    // Opens a connection that ended while nobody spoke, so that the answer need not wait for it.
    if (!stopped()) yield* output.connect.pipe(Effect.ignore, Effect.forkIn(scope));
    if (fast && turn.routing.confirmation === undefined) yield* route(turn);
    if (stopped() && !fast) return;
    const { confirmation } = turn.routing;
    if (confirmation != null) return yield* sayConfirmation(turn, confirmation);
    const sending = send(turn);
    yield* (fast ? sending : Effect.raceFirst(sending, Deferred.await(ending))).pipe(
      Effect.catchCause(
        Effect.fnUntraced(function* (cause) {
          if (Cause.hasInterruptsOnly(cause)) return;
          yield* warn("Streaming voice could not send a request.")(cause);
          output.send({ type: "error", message: NOTICES.unsent });
          yield* announce(NOTICES.unsent);
          settle(turn, "not_sent");
        }),
      ),
    );
  });

  /** Goes on with a request of an earlier call, wherever its run is by now. */
  const resume = Effect.fn("StreamingVoice.resume")(function* (
    turn: StreamingVoiceTurn,
    maySend: boolean,
  ) {
    if (turn.routing.confirmation != null)
      return yield* sayConfirmation(turn, turn.routing.confirmation);
    const { messageId } = turn;
    yield* placeOf(messageId).pipe(
      Effect.flatMap((run) => {
        if (run === undefined) {
          if (maySend && !turn.routing.enabled) return ask(turn);
          settle(turn, "not_sent");
          return Effect.void;
        }
        return inOrder(
          Effect.gen(function* () {
            if (run.userMessageId !== messageId) yield* followPrompt(messageId, run.id);
            yield* endRun(run);
          }),
        ).pipe(Effect.asVoid);
      }),
      Effect.catchCause(warn("Streaming voice could not resume a request.")),
    );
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
  yield* Queue.take(jobs).pipe(Effect.flatten, Effect.forever, Effect.forkIn(scope));
  const asking = yield* input.previousRequests.pipe(
    Effect.andThen(
      Queue.take(asks).pipe(
        Effect.flatten,
        Effect.forever,
        Effect.catchIf(Cause.isDone, () => Effect.void),
      ),
    ),
    Effect.forkIn(input.requestScope),
  );
  yield* Effect.addFinalizer(() => Effect.sync(() => Queue.endUnsafe(asks)));
  yield* followStored("provider-session.attached", (event) =>
    event.type === "provider-session.attached"
      ? followSession(event.payload.id).pipe(
          Effect.catchCause(warn("Streaming voice could not follow a session.")),
        )
      : Effect.void,
  );
  yield* followStored("run.updated", (event) =>
    event.type === "run.updated" ? inOrder(endRun(event.payload)) : Effect.void,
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
    event.type === "runtime-request.updated" ? inOrder(askUser(event)) : Effect.void,
  );
  const { providerSessions } = yield* threads.getThreadRecords(threadId, ["providerSessions"]);
  yield* Effect.forEach(providerSessions, ({ id }) => followSession(id), { discard: true });
  if (input.owed !== undefined) {
    const { maySend, turns: owed } = input.owed;
    for (const turn of owed) yield* Queue.offer(asks, resume(addTurn(turn, turn), maySend));
  }
  yield* Effect.addFinalizer(() =>
    Deferred.succeed(closed, undefined).pipe(
      Effect.andThen(Effect.forEach(turns.values(), logTurn, { discard: true })),
    ),
  );

  const requestId = (number: number) => liveVoiceHandoffMessageId(threadId, `${callId}:${number}`);
  return {
    /** Makes a request of what the user said, unless it is only a sound, such as "[cough]". */
    makeRequest: (said: string, speechEndedAt: number): SpokenRequest | undefined => {
      if (!/[\p{L}\p{N}]/u.test(said.replace(/\[[^\]]*\]?/gu, ""))) return undefined;
      const number = (requested += 1);
      const messageId = requestId(number);
      return { number, messageId, text: said.trim(), speechEndedAt };
    },
    ask: Effect.fnUntraced(function* (request: SpokenRequest, shouldRoute: boolean) {
      if (stopped()) return;
      if (isLiveVoiceBackchannel(request.text)) {
        const midSpeech = yield* output.isMidSpeech.pipe(
          Effect.forkIn(scope, { startImmediately: true }),
        );
        Queue.offerUnsafe(
          asks,
          Effect.gen(function* () {
            if (stopped() || (yield* Fiber.join(midSpeech))) return;
            yield* ask(addTurn(request));
          }),
        );
      } else {
        Queue.offerUnsafe(asks, ask(addTurn(request, undefined, shouldRoute)));
      }
      const open = Array.from(turns.values()).filter(({ end }) => end === undefined).length;
      if (Math.max(open, Queue.sizeUnsafe(asks)) > MAX_WAITING_REQUESTS) input.onOverload();
    }),
    stopAccepting: () => {
      Deferred.doneUnsafe(ending, Effect.succeed("stopped"));
      Queue.endUnsafe(asks);
    },
    finishRequests: Fiber.await(asking).pipe(Effect.asVoid),
    /** Requests whose answer the user has not heard whole and did not interrupt. */
    unanswered: () =>
      Array.from(turns.values()).filter(
        (turn) =>
          !turn.silenced &&
          (turn.routing.confirmation != null
            ? !turn.heard.has(confirmationId(turn))
            : !isOver(turn)),
      ),
    ownsRequest: (messageId: MessageId) => {
      const turn = turns.get(messageId);
      return turn !== undefined && messageId === requestId(turn.number);
    },
    configure: settings.configure,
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
