import { ThreadId, type MessageId, type RunId } from "@t3tools/contracts/baseSchemas";
import { LiveVoiceRpcError } from "@t3tools/contracts/liveVoice";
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
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import type * as StageService from "../../stage/StageService.ts";
import type * as LiveVoiceDecisions from "../LiveVoiceDecisions.ts";
import type * as LiveVoiceHandoffContext from "../LiveVoiceHandoffContext.ts";
import type { PresentationStop } from "../liveVoicePresentation.ts";
import type { StreamingSttEvent } from "./StreamingStt.ts";
import * as StreamingSpeech from "./streamingSpeechLayer.ts";
import { listen, makeMicrophone } from "./streamingVoiceInput.ts";
import {
  makeStreamingVoiceOutput,
  type ReplyOwner,
  type Say,
  type StreamingVoiceFrame,
  type StreamingVoiceOutput,
} from "./streamingVoiceOutput.ts";
import { makeStreamingVoiceTurns, type StreamingVoiceTurn } from "./streamingVoiceTurns.ts";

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
interface PresentationHooks {
  readonly describe: (threadId: ThreadId, callId: string) => Effect.Effect<string | undefined>;
  readonly onInterruption: (call: StreamingVoiceCall) => void;
}

export interface StreamingVoiceCall {
  readonly callId: string;
  /** The thread it is on, which is not the one it was started for if it goes on with a call elsewhere. */
  readonly threadId: ThreadId;
  /** What to send to the client, in order. Ends after `closed`. For one consumer. */
  readonly frames: Stream.Stream<StreamingVoiceFrame>;
  /** Takes microphone audio without waiting. */
  readonly hear: (pcm: Uint8Array) => Effect.Effect<void>;
  readonly handle: (command: Exclude<StreamingVoiceCommand, StartCommand>) => Effect.Effect<void>;
  readonly ownsRequest: (messageId: MessageId) => boolean;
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
    readonly open: (
      start: StartCommand,
      /** Coordinates ownership with Codex on the thread the rejoin actually resolves to. */
      claim: (threadId: ThreadId, open: OpenCall) => OpenCall,
      presentation?: PresentationHooks,
    ) => OpenCall;
    /** Ends the call on a thread for another one that takes its place. False without a call. */
    readonly end: (threadId: ThreadId) => Effect.Effect<boolean>;
    readonly find: (threadId: ThreadId) => Effect.Effect<Option.Option<StreamingVoiceCall>>;
  }
>()("t3/voice/streaming/StreamingVoiceService") {}

interface ActiveCall extends StreamingVoiceCall {
  /** Its id, and those of the dropped calls that it goes on with. */
  readonly callIds: ReadonlySet<string>;
  readonly scope: Scope.Closeable;
  readonly output: StreamingVoiceOutput;
  readonly unanswered: () => ReadonlyArray<StreamingVoiceTurn>;
  readonly stopAccepting: () => void;
  readonly finishRequests: Effect.Effect<void>;
}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const speech = yield* StreamingSpeech.StreamingSpeech;
  const engine = yield* Effect.context<
    | ThreadManagementService.ThreadManagementService
    | ProviderSessionManager.ProviderSessionManagerV2
    | LiveVoiceHandoffContext.LiveVoiceHandoffContext
    | LiveVoiceDecisions.LiveVoiceDecisions
    | StageService.StageService
  >();
  const serviceScope = yield* Effect.scope;
  const locks = yield* KeyedLock.make<ThreadId>();
  const calls = new Map<ThreadId, ActiveCall>();
  const draining = new Map<ThreadId, Effect.Effect<void>>();
  /** Where calls were, for a client that comes back for one from another thread. */
  const past = new Map<string, { readonly threadId: ThreadId; readonly at: number }>();
  /** What the last call on a thread was asked and the user has not heard the answer to. */
  const owed = new Map<
    ThreadId,
    {
      readonly turns: ReadonlyArray<StreamingVoiceTurn>;
      readonly at: number;
      /** The calls whose client may still send what was not sent, once it comes back for one. */
      readonly droppedCallIds: ReadonlySet<string>;
    }
  >();

  const forgetOld = (now: number) => {
    for (const [callId, { at }] of past) if (now - at > OWED_MS) past.delete(callId);
    for (const [threadId, { at }] of owed) if (now - at > OWED_MS) owed.delete(threadId);
  };

  const readError = (threadId: ThreadId) => () =>
    new LiveVoiceRpcError({ threadId, message: "Could not read the thread." });

  /** The client hears that it ended before anything unwinds, however slow a provider is. */
  const endCall = Effect.fn("StreamingVoiceService.endCall")(function* (
    call: ActiveCall,
    how: { readonly error?: string; readonly dropped: boolean },
  ) {
    if (calls.get(call.threadId) !== call) return;
    calls.delete(call.threadId);
    call.stopAccepting();
    const drain = call.finishRequests;
    draining.set(call.threadId, drain);
    const at = yield* Clock.currentTimeMillis;
    past.set(call.callId, { threadId: call.threadId, at });
    // Whoever ended a call on purpose has had the answers that were ready, but not later ones.
    const turns = call.unanswered().filter(({ end }) => how.dropped || end === undefined);
    const droppedCallIds = how.dropped ? call.callIds : new Set<string>();
    if (turns.length > 0) owed.set(call.threadId, { turns, at, droppedCallIds });
    call.output.end(how.error);
    // Delivery can outlive the media and the ownership lock. The next call's requests
    // wait for it in their own worker, so only the old worker can send its pending requests.
    yield* drain.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (draining.get(call.threadId) === drain) draining.delete(call.threadId);
        }),
      ),
      Effect.forkIn(serviceScope),
    );
    yield* drain.pipe(Effect.timeoutOption("5 seconds"));
    yield* Scope.close(call.scope, Exit.void);
  }, Effect.uninterruptible);

  const startCall = Effect.fn("StreamingVoiceService.startCall")(function* (
    start: StartCommand,
    threadId: ThreadId,
    pickedAfter: number,
    presentation: PresentationHooks | undefined,
    savedSettings: Settings,
  ) {
    const { rejoinOf } = start;
    const left = owed.get(threadId);
    const maySend = rejoinOf !== undefined && left?.droppedCallIds.has(rejoinOf) === true;
    const afterSequence = yield* threads
      .getThreadEventSequence(threadId)
      .pipe(Effect.mapError(readError(threadId)));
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
    const { output, turns } = yield* Effect.gen(function* () {
      const output = yield* makeStreamingVoiceOutput(
        callId,
        () => presentation?.onInterruption(call),
        onOverload,
      );
      const turns = yield* makeStreamingVoiceTurns({
        callId,
        threadId,
        projectId: thread.projectId,
        afterSequence,
        pickedAfter,
        // They were picked for the thread it named, and another one keeps its own.
        runConfig: threadId === start.threadId ? start.runConfig : undefined,
        owed: left && { turns: left.turns, maySend },
        forgottenCallId: rejoinOf === undefined || past.has(rejoinOf) ? undefined : rejoinOf,
        output,
        requestScope: serviceScope,
        previousRequests: draining.get(threadId) ?? Effect.void,
        presentationNote: presentation?.describe(threadId, callId) ?? Effect.undefined,
        onOverload,
      });
      return { output, turns };
    }).pipe(
      Scope.provide(scope),
      Effect.provide(callEngine),
      Effect.mapError(readError(threadId)),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    );
    const call: ActiveCall = {
      callId,
      callIds: new Set([callId, ...(maySend ? left.droppedCallIds : [])]),
      threadId,
      scope,
      output,
      unanswered: turns.unanswered,
      stopAccepting: turns.stopAccepting,
      finishRequests: turns.finishRequests,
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
            case "stop":
              return locks.withLock(threadId, endCall(call, { dropped: false }));
            case "configure":
              // Settings picked for one thread could loosen the permissions of another.
              return command.threadId === threadId
                ? turns.configure(command.runConfig)
                : Effect.void;
          }
        }),
      present: (play, options) =>
        options?.answers === undefined
          ? output.present(play, undefined, options?.onStop)
          : turns
              .requestOf(options.answers)
              .pipe(Effect.flatMap((request) => output.present(play, request, options.onStop))),
      ownsRequest: turns.ownsRequest,
      answerFor: turns.requestOf,
    };
    calls.set(threadId, call);
    // Only now, so that a call that could not start leaves them to the next one.
    owed.delete(threadId);
    yield* Effect.logInfo("Selected streaming speech provider.", { callId, provider });

    let isReady = false;
    const onConnected = Effect.sync(() => {
      if (isReady) return;
      isReady = true;
      output.start(
        { type: "ready", callId },
        ...(threadId === start.threadId ? [] : [{ type: "switched", threadId } as const]),
      );
    });
    /** When the words of the turn last changed, since the pause that ends it is no speech. */
    let lastWords = { text: "", at: 0 };
    const canRoute = settings.getSettings.pipe(
      Effect.map(
        ({ liveVoiceDecisionsEnabled, cloudSpeechCredentials }) =>
          liveVoiceDecisionsEnabled && Boolean(cloudSpeechCredentials.openai),
      ),
      Effect.orElseSucceed(() => false),
    );
    const onEvent = Effect.fnUntraced(function* ({ text, type }: StreamingSttEvent) {
      const now = yield* Clock.currentTimeMillis;
      if (type === "partial") {
        if (text !== lastWords.text) lastWords = { text, at: now };
        return yield* output.hearWords(text, false);
      }
      const speechEndedAt = lastWords.text === "" ? now : lastWords.at;
      lastWords = { text: "", at: 0 };
      const request = turns.makeRequest(text, speechEndedAt);
      yield* output.hearWords(text, true, request?.messageId);
      if (request !== undefined) yield* turns.ask(request, yield* canRoute);
    });
    yield* output.connect.pipe(Effect.ignore, Effect.forkIn(scope));
    yield* listen({ callId, microphone: microphone.take, onConnected, onEvent }).pipe(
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
    function* (start, claim, presentation) {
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
      const rejoined = Array.from(calls.values()).find(({ callId }) => callId === rejoinOf);
      const threadId =
        (rejoined ?? (rejoinOf === undefined ? undefined : past.get(rejoinOf)))?.threadId ??
        start.threadId;
      // Read before it waits, since what the user sets in the thread meanwhile is newer.
      const pickedAfter = yield* threads
        .getThreadEventSequence(threadId)
        .pipe(Effect.mapError(readError(threadId)));
      const open = locks.withLock(
        threadId,
        Effect.gen(function* () {
          const current = calls.get(threadId);
          if (current !== undefined) {
            if (rejoinOf !== undefined && rejoinOf !== current.callId)
              return yield* new StreamingVoiceOnAnotherDeviceError({
                threadId,
                moved: threadId !== start.threadId,
              });
            // Without a network, the client could not say that its call dropped.
            yield* endCall(current, { dropped: rejoinOf !== undefined });
          }
          return yield* Effect.acquireRelease(
            startCall(start, threadId, pickedAfter, presentation, savedSettings),
            (call) => endCall(call, { dropped: true }),
          );
        }),
      );
      return yield* claim(threadId, open);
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
  });
});

export const layer = Layer.effect(StreamingVoiceService, make);
