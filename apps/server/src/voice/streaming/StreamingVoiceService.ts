import { ThreadId, type MessageId, type RunId } from "@t3tools/contracts/baseSchemas";
import {
  LiveVoiceRpcError,
  type LiveVoiceHandoffConfig,
  type LiveVoiceSwitchThreadResult,
  type LiveVoiceThread,
} from "@t3tools/contracts/liveVoice";
import { isManagedSettingPath, managedPolicyDeniedMessage } from "@t3tools/contracts/managedPolicy";
import { resolveStreamingSpeechProvider } from "@t3tools/contracts/speech";
import type { ServerSettings as Settings } from "@t3tools/contracts/settings";
import type { StreamingVoiceCommand } from "@t3tools/contracts/streamingVoice";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import type * as RuntimePolicy from "../../orchestration-v2/RuntimePolicy.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import type * as StageService from "../../stage/StageService.ts";
import type * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import type * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import type * as LiveVoiceDecisions from "../LiveVoiceDecisions.ts";
import type * as LiveVoiceHandoffContext from "../LiveVoiceHandoffContext.ts";
import { makeLiveVoiceModels } from "../liveVoiceModels.ts";
import { VoiceActions } from "../liveVoiceRouter.ts";
import { MOVE_REFUSALS, MOVE_WORDS, withBothThreads } from "../liveVoiceMove.ts";
import type { PresentationNote, PresentationStop } from "../liveVoicePresentation.ts";
import type { StreamingSttEvent } from "./StreamingStt.ts";
import * as StreamingSpeech from "./streamingSpeechLayer.ts";
import { listen, makeMicrophone } from "./streamingVoiceInput.ts";
import {
  makeStreamingVoiceRequests,
  type MoveAsker,
  type StreamingVoiceRequests,
} from "./streamingVoiceRequests.ts";
import {
  makeStreamingVoiceOutput,
  type ReplyOwner,
  type Say,
  type StreamingVoiceFrame,
  type StreamingVoiceOutput,
} from "./streamingVoiceOutput.ts";
import { prepareSession } from "./streamingVoiceSessions.ts";
import type { StreamingVoicePicks } from "./streamingVoiceSettings.ts";
import {
  makeStreamingVoiceTurns,
  type CallPosition,
  type OwedRequest,
  type StreamingVoiceTurns,
} from "./streamingVoiceTurns.ts";

/** How long the next call still speaks what the last one owed, as on a Codex call. */
const OWED_MS = 15 * 60 * 1_000;
const OVERLOADED = "The call fell too far behind and ended. The thread has everything.";

/** A rejoin found another client's call on the thread. The words are those of a Codex call. */
export class StreamingVoiceOnAnotherDeviceError extends Schema.TaggedError<StreamingVoiceOnAnotherDeviceError>()(
  "StreamingVoiceOnAnotherDeviceError",
  {
    threadId: ThreadId,
    /** The client goes on with a call that is not on the thread it named. */
    moved: Schema.Boolean,
  },
) {
  override get message() {
    return this.moved
      ? "Your call moved to a thread that is on a call on another device. End that one first."
      : "This thread is on a call on another device. End that one first.";
  }
}

type StartCommand = Extract<StreamingVoiceCommand, { readonly type: "start" }>;
type OpenCall = Effect.Effect<
  StreamingVoiceCall,
  LiveVoiceRpcError | StreamingVoiceOnAnotherDeviceError,
  Scope.Scope
>;
/** What both engines share, from the service that holds the threads for either. */
interface CallHooks {
  /**
   * Holds the thread that `threadOf` names, also when that changes meanwhile, and gives the call the
   * place of one on the other engine. A rejoin is refused there instead.
   */
  readonly claim: (threadOf: () => ThreadId, open: (threadId: ThreadId) => OpenCall) => OpenCall;
  readonly takesCalls: (threadId: ThreadId) => Effect.Effect<boolean>;
  /** Finds the thread, holds it and the one the call is on, and then has the call `move`. */
  readonly switchThread: (
    call: StreamingVoiceCall,
    toThreadId: ThreadId,
    asker: MoveAsker,
  ) => Effect.Effect<LiveVoiceSwitchThreadResult, LiveVoiceRpcError>;
  readonly describe: (
    threadId: ThreadId,
    callId: string,
  ) => Effect.Effect<PresentationNote | undefined>;
  readonly resume: (call: StreamingVoiceCall, now: number) => Effect.Effect<boolean> | undefined;
  readonly onInterruption: (call: StreamingVoiceCall) => void;
  /** Called once, when the call says nothing more. */
  readonly onEnd: (call: StreamingVoiceCall) => Effect.Effect<void>;
}

export interface StreamingVoiceCall {
  readonly callId: string;
  /** The thread it is on by now. */
  readonly threadId: ThreadId;
  readonly previousThreadId: ThreadId | undefined;
  /** What to send to the client, in order. Ends after `closed`. For one consumer. */
  readonly frames: Stream.Stream<StreamingVoiceFrame>;
  /** Takes microphone audio without waiting. */
  readonly hear: (pcm: Uint8Array) => Effect.Effect<void>;
  readonly handle: (command: Exclude<StreamingVoiceCommand, StartCommand>) => Effect.Effect<void>;
  /** Whether it was asked for on this call, or on the one it rejoined, wherever that was then. */
  readonly ownsRequest: (messageId: MessageId) => boolean;
  /**
   * Goes on on another thread, with the same connection, microphone and voice. The caller holds both
   * threads. Fails, and stays, if the call is over or `check` fails, which comes last.
   */
  readonly move: (
    thread: LiveVoiceThread,
    asker: MoveAsker,
    check: Effect.Effect<void, LiveVoiceRpcError>,
  ) => Effect.Effect<void, LiveVoiceRpcError>;
  readonly answerFor: (runId: RunId) => Effect.Effect<ReplyOwner | undefined>;
  /**
   * Runs a presentation, which speaks one segment at a time through `say`. It is interrupted, and
   * ends as "stopped", once the user talks or interrupts, another one replaces it, or the call ends.
   * Other replies wait until it is over. With `answers`, the run that asked for it, the request of
   * that run gets no spoken reply of its own once a step was heard.
   */
  readonly present: <E, R>(
    play: (say: Say) => Effect.Effect<void, E, R>,
    options?: { readonly answers?: RunId; readonly onStop?: (reason: PresentationStop) => void },
  ) => Effect.Effect<"finished" | "stopped", E, R>;
}

/** Live calls that stream speech in and out, and leave the thinking to the thread's own model. */
export class StreamingVoiceService extends Context.Service<
  StreamingVoiceService,
  {
    /**
     * Starts a call, whose `ready` follows once it can hear, and ends the one its thread was on. Only
     * a rejoin never ends another client's call. Closing the scope ends the call as dropped.
     */
    readonly open: (start: StartCommand, hooks: CallHooks) => OpenCall;
    /** Ends the call on a thread for another one that takes its place. False without a call. */
    readonly end: (threadId: ThreadId) => Effect.Effect<boolean>;
    readonly find: (threadId: ThreadId) => Effect.Effect<Option.Option<StreamingVoiceCall>>;
    /** Finds a call wherever it is by now. */
    readonly findCall: (
      matches: (call: StreamingVoiceCall) => boolean,
    ) => Effect.Effect<Option.Option<StreamingVoiceCall>>;
  }
>()("t3/voice/streaming/StreamingVoiceService") {}

/** What a call asked one thread, and how it follows the answers. */
interface Leg {
  readonly threadId: ThreadId;
  readonly scope: Scope.Closeable;
  readonly turns: StreamingVoiceTurns;
  readonly actions: VoiceActions;
}

interface ActiveCall extends StreamingVoiceCall {
  readonly rejoinOf: string | undefined;
  readonly onEnd: Effect.Effect<void>;
  readonly scope: Scope.Closeable;
  readonly output: StreamingVoiceOutput;
  readonly requests: StreamingVoiceRequests;
  /** The thread it is on comes first. The others still work on something it was asked there. */
  readonly legs: () => ReadonlyArray<Leg>;
}

interface Owed {
  /** For the thread the call was on, and for others that it had left. */
  readonly threads: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly requests: ReadonlyArray<OwedRequest>;
  }>;
  readonly at: number;
}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const speech = yield* StreamingSpeech.StreamingSpeech;
  const models = yield* makeLiveVoiceModels;
  const engine = yield* Effect.context<
    | ThreadManagementService.ThreadManagementService
    | ProviderSessionManager.ProviderSessionManagerV2
    | RuntimePolicy.RuntimePolicyV2
    | LiveVoiceHandoffContext.LiveVoiceHandoffContext
    | LiveVoiceDecisions.LiveVoiceDecisions
    | StageService.StageService
    | ProjectStore.ProjectStoreV2
    | ProviderRegistry.ProviderRegistry
    | ServerSettings.ServerSettingsService
    | SecureRandom.SecureRandom
  >();
  const serviceScope = yield* Effect.scope;
  const locks = yield* KeyedLock.make<ThreadId>();
  const calls = new Map<ThreadId, ActiveCall>();
  /** Held while something is sent to a thread. */
  const sending = yield* KeyedLock.make<ThreadId>();
  /** Calls that are over and may still send what was said on them, oldest first. */
  const draining = new Map<
    ThreadId,
    ReadonlyArray<{ readonly callId: string; readonly sent: Effect.Effect<void> }>
  >();
  /** Where calls were, for a client that comes back for one from another thread. */
  const past = new Map<
    string,
    {
      readonly threadId: ThreadId;
      readonly previousThreadId: ThreadId | undefined;
      readonly picks: StreamingVoicePicks | undefined;
      readonly at: number;
    }
  >();
  /** What the last call on a thread was asked and the user has not heard the answer to. */
  const owed = new Map<ThreadId, Owed>();

  const forgetOld = (now: number) => {
    for (const [callId, { at }] of past) if (now - at > OWED_MS) past.delete(callId);
    for (const [threadId, { at }] of owed) if (now - at > OWED_MS) owed.delete(threadId);
  };

  const readError = (threadId: ThreadId) => () =>
    new LiveVoiceRpcError({ threadId, message: "Could not read the thread." });

  /** Waits until all calls that ended on a thread before this one have sent what was said on them. */
  const awaitEarlier = (threadId: ThreadId, callId: string) =>
    Effect.suspend(() => {
      const calls = draining.get(threadId) ?? [];
      const own = calls.findIndex((call) => call.callId === callId);
      return Effect.forEach(own === -1 ? calls : calls.slice(0, own), ({ sent }) => sent, {
        discard: true,
      });
    });

  /** The client hears that it ended before anything unwinds, however slow a provider is. */
  const endCall = Effect.fn("StreamingVoiceService.endCall")(function* (
    call: ActiveCall,
    how: { readonly error?: string; readonly dropped: boolean },
  ) {
    if (calls.get(call.threadId) !== call) return;
    const { callId, previousThreadId, requests, threadId } = call;
    calls.delete(threadId);
    // Whoever ended a call on purpose has had the answers that were ready, but not later ones.
    const threads = call.legs().flatMap((leg) => {
      const open: ReadonlyArray<OwedRequest> = [
        ...leg.turns.unanswered().filter(({ end }) => how.dropped || end === undefined),
        ...(leg.threadId === threadId ? requests.waiting() : []),
      ];
      return open.length === 0 ? [] : [{ threadId: leg.threadId, requests: open }];
    });
    // This can send at once, and a request that failed is over by then.
    requests.stopAccepting();
    const last = { callId, sent: requests.finished };
    draining.set(threadId, [...(draining.get(threadId) ?? []), last]);
    const at = yield* Clock.currentTimeMillis;
    past.set(callId, { threadId, previousThreadId, picks: call.legs()[0]?.turns.picks(), at });
    if (threads.length > 0) owed.set(threadId, { threads, at });
    call.output.end(how.error);
    yield* call.onEnd;
    // Delivery can outlive the media and the ownership lock.
    yield* last.sent.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          const others = draining.get(threadId)?.filter((other) => other !== last) ?? [];
          if (others.length > 0) draining.set(threadId, others);
          else draining.delete(threadId);
        }),
      ),
      Effect.forkIn(serviceScope),
    );
    yield* last.sent.pipe(Effect.timeoutOption("5 seconds"));
    yield* Scope.close(call.scope, Exit.void);
  }, Effect.uninterruptible);

  const startCall = Effect.fn("StreamingVoiceService.startCall")(function* (
    start: StartCommand,
    threadId: ThreadId,
    pickedAfter: number,
    hooks: CallHooks,
    savedSettings: Settings,
  ) {
    const { rejoinOf } = start;
    const left = owed.get(threadId);
    // A client that comes back goes on with the same conversation, so its agent can still use the call.
    const rejoined = new Set(
      rejoinOf === undefined
        ? []
        : left?.threads.flatMap(({ requests }) => requests.map(({ messageId }) => messageId)),
    );
    const { thread } = yield* threads
      .getThreadRecords(threadId, [])
      .pipe(Effect.mapError(readError(threadId)));
    const { liveVoiceStreamingSpeechProvider, cloudSpeechCredentials } = resolveProjectSettings(
      savedSettings,
      thread.projectId,
    ).settings;
    const provider = resolveStreamingSpeechProvider(liveVoiceStreamingSpeechProvider, {
      openai: Boolean(cloudSpeechCredentials.openai),
      elevenlabs: Boolean(cloudSpeechCredentials.elevenlabs),
    });
    const callEngine = Context.merge(engine, speech.forCall(provider));
    const callId = yield* random.uuidV4();
    const scope = yield* Scope.fork(serviceScope);
    const microphone = makeMicrophone();
    const overloaded = yield* Deferred.make<void>();
    const onOverload = () => {
      Deferred.doneUnsafe(overloaded, Effect.void);
    };
    const position: CallPosition = {
      threadId,
      previousThreadId: rejoinOf === undefined ? undefined : past.get(rejoinOf)?.previousThreadId,
      movedBy: undefined,
    };
    const legs = new Map<ThreadId, Leg>();
    const callModel = yield* models.forCall({
      callId,
      rejoinOf,
      threadId,
      shown: threadId === start.threadId ? start.runConfig?.modelSelection : undefined,
    });
    /** With what the next request there runs on, so that no session is opened for another model. */
    const prepare = ({ scope, threadId }: Leg, picked?: LiveVoiceHandoffConfig) =>
      callModel.next(threadId).pipe(
        Effect.flatMap((chosen) =>
          prepareSession({
            callId,
            threadId,
            picked: chosen ?? picked?.modelSelection,
            background: serviceScope,
          }),
        ),
        Scope.provide(scope),
        Effect.provide(engine),
      );
    /** Held while the call moves or lets go of a thread that it has left. */
    const moving = yield* Semaphore.make(1);
    const idleLegs = yield* Queue.unbounded<ThreadId>();
    const makeLeg = Effect.fn("StreamingVoiceService.makeLeg")(function* (
      legThreadId: ThreadId,
      {
        runConfig,
        lastPicks,
        owed = [],
      }: {
        readonly runConfig?: LiveVoiceHandoffConfig | undefined;
        readonly lastPicks?: StreamingVoicePicks | undefined;
        /** Only for the first turns there, since the call has dealt with these by the next time. */
        readonly owed?: ReadonlyArray<OwedRequest> | undefined;
      } = {},
    ) {
      const afterSequence = yield* threads.getThreadEventSequence(legThreadId);
      const { thread } = yield* threads.getThreadRecords(legThreadId, []);
      const legScope = yield* Scope.fork(scope);
      const turns = yield* makeStreamingVoiceTurns({
        callId,
        threadId: legThreadId,
        projectId: thread.projectId,
        afterSequence,
        pickedAfter,
        runConfig,
        lastPicks,
        callModel,
        owed,
        forgottenCallId: rejoinOf === undefined || past.has(rejoinOf) ? undefined : rejoinOf,
        output,
        position,
        callNote: hooks.describe(legThreadId, callId),
        onIdle: () => {
          Queue.offerUnsafe(idleLegs, legThreadId);
        },
      }).pipe(
        Scope.provide(legScope),
        Effect.onError(() => Scope.close(legScope, Exit.void)),
      );
      return {
        threadId: legThreadId,
        scope: legScope,
        turns,
        actions: new VoiceActions(),
      } satisfies Leg;
    }, Effect.provide(callEngine));

    const output = yield* makeStreamingVoiceOutput(
      callId,
      () => hooks.onInterruption(call),
      onOverload,
    ).pipe(Scope.provide(scope), Effect.provide(callEngine));
    let repliesMuted = start.repliesMuted === true;
    output.setMuted(repliesMuted);
    const before = rejoinOf === undefined ? undefined : past.get(rejoinOf);
    // They were picked for the thread it named, and another one keeps its own.
    const runConfig = threadId === start.threadId ? start.runConfig : undefined;
    // Whoever presses Call picks all of them again.
    const lastPicks =
      start.runConfig === undefined && before?.threadId === threadId ? before.picks : undefined;
    let leg = yield* makeLeg(threadId, {
      runConfig,
      lastPicks,
      owed: left?.threads.find((owes) => owes.threadId === threadId)?.requests,
    }).pipe(
      Effect.mapError(readError(threadId)),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    );
    const first = leg;
    legs.set(threadId, first);
    const requests = yield* makeStreamingVoiceRequests({
      callId,
      output,
      position,
      turns: () => leg.turns,
      actions: () => leg.actions,
      resume: (now) => hooks.resume(call, now),
      requestScope: serviceScope,
      sending,
      awaitEarlier: (threadId) =>
        Effect.andThen(output.awaitPresentation, awaitEarlier(threadId, callId)),
      switchThread: (toThreadId, asker) => hooks.switchThread(call, toThreadId, asker),
      onOverload,
    }).pipe(Scope.provide(scope), Effect.provide(callEngine));

    /** Caller holds both threads and `moving`. */
    const moveTo = Effect.fn("StreamingVoiceService.moveTo")(function* (
      to: LiveVoiceThread,
      asker: MoveAsker,
      check: Effect.Effect<void, LiveVoiceRpcError>,
    ) {
      const from = leg;
      const known = legs.get(to.threadId);
      // Without any settings: the thread's own ones count until a client picks some there.
      const next =
        known ?? (yield* makeLeg(to.threadId).pipe(Effect.mapError(readError(to.threadId))));
      const words = MOVE_WORDS.switched(to.title);
      const answered = yield* from.turns
        .betweenWrites(
          Effect.gen(function* () {
            yield* check;
            if (calls.get(from.threadId) !== call)
              return yield* new LiveVoiceRpcError({
                threadId: to.threadId,
                message: MOVE_REFUSALS.ended,
              });
            const movedBefore = position.movedBy?.messageId;
            // The call can end at any time, so from here on it moves in one step.
            calls.delete(from.threadId);
            calls.set(to.threadId, call);
            legs.set(to.threadId, next);
            leg = next;
            position.previousThreadId = from.threadId;
            position.threadId = to.threadId;
            position.movedBy =
              asker.type === "agent" && asker.messageId !== undefined
                ? { messageId: asker.messageId, confirmation: words, confirmed: false }
                : undefined;
            known?.turns.comeBack();
            output.stopPresenting();
            // The agent of an earlier move can still talk, from a thread that was left before.
            for (const other of legs.values())
              if (other === from || (other !== next && other.turns.hasAsked(movedBefore)))
                other.turns.leave();
            output.send({ type: "switched", threadId: to.threadId });
            return asker.type === "spoken" ? asker.accept(words, to.threadId) : undefined;
          }),
        )
        .pipe(
          Effect.onError(() =>
            known === undefined ? Scope.close(next.scope, Exit.void) : Effect.void,
          ),
        );
      if (answered !== undefined) yield* next.turns.confirm(answered);
      yield* Effect.forEach(legs.values(), ({ turns }) => turns.catchUp, { discard: true });
      yield* prepare(next);
      yield* Effect.logInfo("streaming_voice.moved", { callId, by: asker.type });
    });

    const call: ActiveCall = {
      callId,
      rejoinOf,
      onEnd: Effect.suspend(() => hooks.onEnd(call)),
      get threadId() {
        return position.threadId;
      },
      get previousThreadId() {
        return position.previousThreadId;
      },
      scope,
      output,
      requests,
      legs: () => [leg, ...Array.from(legs.values()).filter((other) => other !== leg)],
      frames: output.frames,
      hear: (pcm) => Effect.sync(() => microphone.offer(pcm)),
      handle: (command) =>
        Effect.suspend(() => {
          switch (command.type) {
            case "interrupt":
              output.interrupt(command.replyId, command.playedMs);
              return Effect.void;
            case "playback-finished":
              output.finishPlayback(command.replyId);
              return Effect.void;
            case "ping":
              output.send({ type: "pong" });
              return Effect.void;
            case "stop":
              return locks.withLock(position.threadId, endCall(call, { dropped: false }));
            case "mute-replies":
              repliesMuted = command.muted;
              output.setMuted(repliesMuted);
              return Effect.void;
            case "configure":
              // Settings picked for one thread could loosen the permissions of another.
              return command.threadId === position.threadId
                ? leg.turns.configure(command.runConfig)
                : Effect.void;
          }
        }),
      move: (thread, asker, check) =>
        withBothThreads(
          locks,
          [position.threadId, thread.threadId],
          moving.withPermit(moveTo(thread, asker, check).pipe(Effect.uninterruptible)),
        ),
      present: (play, options) =>
        options?.answers === undefined
          ? output.present(play, undefined, options?.onStop)
          : leg.turns
              .requestOf(options.answers)
              .pipe(Effect.flatMap((request) => output.present(play, request, options.onStop))),
      ownsRequest: (messageId) => requests.owns(messageId) || rejoined.has(messageId),
      answerFor: (runId) => leg.turns.requestOf(runId),
    };
    calls.set(threadId, call);
    // Only now, so that a call that could not start leaves them to the next one.
    owed.delete(threadId);
    requests.resume(leg.turns);
    // What earlier calls asked on threads that they had left by the end.
    for (const { threadId: elsewhere, requests: asked } of left?.threads ?? []) {
      if (elsewhere === threadId) continue;
      yield* makeLeg(elsewhere, { owed: asked }).pipe(
        Effect.tap((added) =>
          Effect.sync(() => {
            legs.set(elsewhere, added);
            requests.resume(added.turns);
          }),
        ),
        Effect.catch(() =>
          Effect.logWarning("Streaming voice lost what a thread still owed.", { callId }),
        ),
      );
    }
    yield* Queue.take(idleLegs).pipe(
      Effect.flatMap((idleThreadId) =>
        moving.withPermit(
          Effect.suspend(() => {
            const idle = legs.get(idleThreadId);
            if (idle === undefined || !idle.turns.isIdle()) return Effect.void;
            legs.delete(idleThreadId);
            return Scope.close(idle.scope, Exit.void);
          }),
        ),
      ),
      Effect.forever,
      Effect.forkIn(scope),
    );
    yield* Effect.logInfo("Selected streaming speech provider.", {
      callId,
      // What the client measures comes under this name.
      attemptId: start.attemptId,
      provider,
    });

    /** Only on a call that works. Its agent's session is opened ahead once the model is known. */
    const giveModel = Effect.gen(function* () {
      const pick = yield* callModel.give(threadId);
      if (pick !== undefined) output.send({ type: "model-pick", threadId, pick });
      yield* prepare(first, runConfig);
    });
    const chosen = rejoinOf === undefined ? yield* callModel.next(threadId) : undefined;
    let isReady = false;
    const onConnected = Effect.gen(function* () {
      if (isReady) return;
      isReady = true;
      output.start(
        { type: "ready", callId, mutesReplies: true, reconnects: true },
        ...(position.threadId === start.threadId
          ? []
          : [{ type: "switched", threadId: position.threadId } as const]),
      );
      if (chosen !== undefined) yield* Effect.forkIn(giveModel, scope);
    });
    /** For how long nobody has said anything, the call included. */
    let quietSeconds = 0;
    const isQuiet = () => isReady && lastWords.text === "" && output.isQuiet();
    /** When the words of the turn last changed, since the pause that ends it is no speech. */
    let lastWords = { text: "", at: 0 };
    const onEvent = Effect.fnUntraced(function* ({ text, type }: StreamingSttEvent) {
      const now = yield* Clock.currentTimeMillis;
      if (text.trim() !== "") quietSeconds = 0;
      if (type !== "committed") {
        const isNew = text !== lastWords.text;
        if (isNew) lastWords = { text, at: now };
        // The client has the words already when there is only a pause after them.
        if (isNew || type === "partial") yield* output.hearWords(text, false);
        return yield* requests.foresee(text, type === "paused");
      }
      const speechEndedAt = lastWords.text === "" ? now : lastWords.at;
      lastWords = { text: "", at: 0 };
      const messageId = yield* requests.hear(text, speechEndedAt);
      yield* output.hearWords(text, true, messageId);
    });
    yield* Effect.sleep("1 second").pipe(
      Effect.flatMap(() => {
        quietSeconds = isQuiet() ? quietSeconds + 1 : 0;
        if (quietSeconds === 0) return Effect.void;
        return leg.turns.fillSilence({
          seconds: quietSeconds,
          isAwaited: requests.waiting().length > 0,
          repliesMuted,
          isStillQuiet: () => quietSeconds > 0 && isQuiet(),
        });
      }),
      Effect.forever,
      Effect.forkIn(scope),
    );
    yield* output.connect.pipe(Effect.ignore, Effect.forkIn(scope));
    if (chosen === undefined) yield* prepare(first, runConfig ?? lastPicks?.settings);
    yield* listen({
      callId,
      microphone: microphone.take,
      speechLanguage: start.speechLanguage,
      onConnected,
      onEvent,
    }).pipe(
      Effect.provide(callEngine),
      Effect.raceFirst(Effect.as(Deferred.await(overloaded), OVERLOADED)),
      // It runs in the call's scope, which cannot close before it is over.
      Effect.flatMap((error) =>
        Effect.forkIn(endCall(call, { error, dropped: true }), serviceScope),
      ),
      Effect.forkIn(scope),
    );
    return call;
  });

  const open: StreamingVoiceService["Service"]["open"] = Effect.fn("StreamingVoiceService.open")(
    function* (start, hooks) {
      const { rejoinOf } = start;
      const savedSettings = yield* settings.getSettings.pipe(
        Effect.mapError(readError(start.threadId)),
      );
      const { liveVoiceEnabled, liveVoiceEngine } = savedSettings;
      const { managedPolicy } = settings;
      if (managedPolicy !== undefined) {
        const denied =
          !liveVoiceEnabled && isManagedSettingPath(managedPolicy, "liveVoiceEnabled")
            ? "live voice"
            : liveVoiceEngine !== "streaming" &&
                isManagedSettingPath(managedPolicy, "liveVoiceEngine")
              ? "streaming voice"
              : undefined;
        if (denied !== undefined)
          return yield* new LiveVoiceRpcError({
            threadId: start.threadId,
            message: managedPolicyDeniedMessage(managedPolicy.organization, denied),
          });
      }
      if (!liveVoiceEnabled)
        return yield* new LiveVoiceRpcError({
          threadId: start.threadId,
          message: "Live voice is turned off in Settings → Voice.",
        });
      forgetOld(yield* Clock.currentTimeMillis);
      const left = rejoinOf === undefined ? undefined : past.get(rejoinOf);
      // Another call there refuses this one below, rather than leaving the client with two.
      const goesOn =
        left !== undefined &&
        (left.threadId === start.threadId ||
          calls.has(left.threadId) ||
          (yield* hooks.takesCalls(left.threadId)));
      // A client whose connection was lost again before it heard of the new call names the old one.
      const isOwn = (call: ActiveCall) =>
        rejoinOf !== undefined && (call.callId === rejoinOf || call.rejoinOf === rejoinOf);
      const threadOf = () => {
        const live = Array.from(calls.values()).find(isOwn);
        const ended = rejoinOf === undefined ? undefined : past.get(rejoinOf);
        // It can move, and end, until its thread is held.
        const last = live ?? (goesOn || ended !== left ? ended : undefined);
        return last?.threadId ?? start.threadId;
      };
      // Read before it waits, since what the user sets in the thread meanwhile is newer.
      const pickedAfter = yield* threads
        .getThreadEventSequence(start.threadId)
        .pipe(Effect.mapError(readError(start.threadId)));
      return yield* hooks.claim(threadOf, (threadId) =>
        locks.withLock(
          threadId,
          Effect.gen(function* () {
            const current = calls.get(threadId);
            if (current !== undefined) {
              if (rejoinOf !== undefined && !isOwn(current))
                return yield* new StreamingVoiceOnAnotherDeviceError({
                  threadId,
                  moved: threadId !== start.threadId,
                });
              // Without a network, the client could not say that its call dropped.
              yield* endCall(current, { dropped: rejoinOf !== undefined });
            }
            return yield* Effect.acquireRelease(
              startCall(start, threadId, pickedAfter, hooks, savedSettings),
              (call) => endCall(call, { dropped: true }),
            );
          }),
        ),
      );
    },
  );

  return StreamingVoiceService.of({
    open,
    end: Effect.fn("StreamingVoiceService.end")((threadId) =>
      locks.withLock(
        threadId,
        Effect.suspend(() => {
          const call = calls.get(threadId);
          return call === undefined
            ? Effect.succeed(false)
            : endCall(call, { dropped: false }).pipe(Effect.as(true));
        }),
      ),
    ),
    find: Effect.fn("StreamingVoiceService.find")((threadId) =>
      Effect.sync(() => Option.fromUndefinedOr(calls.get(threadId))),
    ),
    findCall: Effect.fn("StreamingVoiceService.findCall")((matches) =>
      Effect.sync(() => Option.fromUndefinedOr(Array.from(calls.values()).find(matches))),
    ),
  });
});

export const layer = Layer.effect(StreamingVoiceService, make);
