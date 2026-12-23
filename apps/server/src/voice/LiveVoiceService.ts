import {
  CommandId,
  DEFAULT_LIVE_VOICE,
  isLiveVoiceHandoffMessageId,
  liveVoiceHandoffMessageId,
  LiveVoiceRpcError,
  liveVoiceTranscriptIds,
  ProviderSessionId,
  type LiveVoiceCallStatus,
  type LiveVoiceConfigureInput,
  type LiveVoiceHandoffConfig,
  type LiveVoiceEvent,
  type LiveVoiceStartInput,
  type LiveVoiceStartResult,
  type LiveVoiceAttemptInput,
  type MessageId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Subagent,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  describeTurn,
  finalAnswer,
  settledConversation,
  STARTUP_READ_LIMIT,
  startupContext,
  type LiveVoiceContextMessage,
} from "./liveVoiceContext.ts";

export interface LiveVoiceServiceShape {
  /** Opens the provider thread while the client is still negotiating media. */
  readonly prepare: (
    input: LiveVoiceAttemptInput,
  ) => Effect.Effect<{ readonly prepared: boolean }, LiveVoiceRpcError>;
  /** Changes the settings the next handoff snapshots; no effect without a call. */
  readonly configure: (
    input: LiveVoiceConfigureInput,
  ) => Effect.Effect<{ readonly configured: boolean }, LiveVoiceRpcError>;
  /** Replaces any call already on the thread. */
  readonly start: (
    input: LiveVoiceStartInput,
  ) => Effect.Effect<LiveVoiceStartResult, LiveVoiceRpcError>;
  readonly stop: (
    input: LiveVoiceAttemptInput,
  ) => Effect.Effect<{ readonly stopped: boolean }, LiveVoiceRpcError>;
  /** Starts with a snapshot of every call, so a reconnecting client can catch up. */
  readonly subscribe: Stream.Stream<LiveVoiceEvent>;
}

export class LiveVoiceService extends Context.Service<LiveVoiceService, LiveVoiceServiceShape>()(
  "t3/voice/LiveVoiceService",
) {}

type HandoffUpdate = {
  readonly handoffId: string;
  readonly kind: "handoff" | "checkin";
  readonly text: string;
  readonly done: boolean;
  readonly deliveredByServer?: true;
};

interface Binding {
  readonly projectId: ProjectId;
  readonly realtime: ProviderAdapter.ProviderAdapterRealtime;
  readonly providerSessionId: ProviderSessionId;
  /** Recreates the native thread after the app-server lost it. */
  readonly recreateThread: Effect.Effect<
    OrchestrationV2ProviderThread,
    ProviderAdapter.ProviderAdapterError
  >;
  providerThread: OrchestrationV2ProviderThread;
  nativeThreadId: string;
}

interface Call {
  readonly attemptId: string;
  readonly callId: string;
  readonly scope: Scope.Closeable;
  /** Sends updates to Codex. Closed before Codex is told to stop, so none can follow the stop. */
  readonly followers: Scope.Closeable;
  /** Replaced when the start is retried. */
  answer: Deferred.Deferred<string, LiveVoiceRpcError>;
  handoffConfig: LiveVoiceHandoffConfig | undefined;
  readonly handoffs: Map<string, HandoffUpdate>;
  /** Thread messages the call has already been given, by either a shared turn or a handoff. */
  readonly knownMessages: Set<MessageId>;
  /** Held while a turn is being shared, so a handoff cannot count on an answer Codex may refuse. */
  readonly giving: Semaphore.Semaphore;
  status: Exclude<LiveVoiceCallStatus, "closed">;
  transcriptSequence: number;
}

interface ThreadVoice {
  preparedBy: string | null;
  binding: Binding | null;
  call: Call | null;
}

const ANSWER_TIMEOUT = "10 seconds";
const STOP_TIMEOUT = "10 seconds";
const APPEND_TIMEOUT = "10 seconds";
const HANDOFF_WAIT_MS = 30 * 60 * 1_000;
/** An unread steer moves once its turn's checkpoint is captured; one that never moves is lost. */
const HANDOFF_SETTLE_WAIT = "5 minutes";
/** Later turns wait behind this one, so sharing gives up on a stuck steer sooner. */
const SHARE_SETTLE_WAIT = "30 seconds";

const isLiveVoiceRpcError = Schema.is(LiveVoiceRpcError);

/** Codex keeps native threads in memory, so an app-server restart forgets them. */
const isMissingThreadError = (message: string): boolean =>
  /thread.{0,60}(?:not found|missing|not loaded|no longer loaded)|no such thread/i.test(message);

/** An older Codex names the request field; a newer one says "initial realtime items". */
const isInitialItemsError = (message: string): boolean =>
  /initial[\s_]*(?:realtime\s+)?items?/i.test(message);

const FINISHED_SUBAGENT_STATUSES: ReadonlySet<OrchestrationV2Subagent["status"]> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

const describeCheckIn = (subagent: OrchestrationV2Subagent): string => {
  const name = subagent.title ?? "A background task";
  const result = subagent.result?.trim();
  return result ? `${name} ${subagent.status}: ${result}` : `${name} ${subagent.status}.`;
};

// Protocol wrappers keep the provider's message in payload or cause.
const causeMessage = (cause: unknown): string | undefined => {
  if (typeof cause === "string") return cause;
  if (typeof cause !== "object" || cause === null) return undefined;
  const record = cause as Record<string, unknown>;
  for (const nested of [record.payload, record.cause, record.error]) {
    const message = causeMessage(nested);
    if (message !== undefined && message.length > 0) return message;
  }
  return typeof record.message === "string" ? record.message : undefined;
};

const voiceError = (threadId: ThreadId, message: string, cause?: unknown) => {
  if (isLiveVoiceRpcError(cause)) return cause;
  const detail = causeMessage(cause);
  return new LiveVoiceRpcError({
    threadId,
    message: detail === undefined || detail === message ? message : `${message} ${detail}`,
  });
};

const readRealtimeHandoff = (
  item: unknown,
): { readonly handoffId: string; readonly request: string } | null => {
  if (typeof item !== "object" || item === null) return null;
  const record = item as Record<string, unknown>;
  if (record.type !== "handoff_request") return null;
  const handoffId = typeof record.handoff_id === "string" ? record.handoff_id.trim() : "";
  const request = typeof record.input_transcript === "string" ? record.input_transcript.trim() : "";
  return handoffId === "" || request === "" ? null : { handoffId, request };
};

const make = Effect.gen(function* () {
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const runtimePolicies = yield* RuntimePolicy.RuntimePolicyV2;
  const random = yield* SecureRandom.SecureRandom;
  const serviceScope = yield* Effect.scope;
  const locks = yield* KeyedLock.make<ThreadId>();
  const events = yield* PubSub.unbounded<LiveVoiceEvent>();
  const voices = new Map<ThreadId, ThreadVoice>();

  const publish = (event: LiveVoiceEvent) => PubSub.publish(events, event).pipe(Effect.asVoid);
  const publishStatus = (
    threadId: ThreadId,
    call: Call,
    status: LiveVoiceCallStatus,
    error?: string,
  ) =>
    publish({
      type: "status",
      threadId,
      callId: call.callId,
      status,
      ...(error === undefined ? {} : { error }),
    });
  const isCurrent = (threadId: ThreadId, call: Call) => voices.get(threadId)?.call === call;

  const bind = Effect.fn("LiveVoiceService.bind")(
    function* (threadId: ThreadId) {
      const records = yield* threads.getThreadRecords(threadId, [
        "providerThreads",
        "providerSessions",
      ]);
      const thread = records.thread;
      const instanceId = thread.modelSelection.instanceId;
      if ((yield* settings.getCachedAutoPools).some((pool) => pool.instanceId === instanceId)) {
        return yield* voiceError(threadId, "Live voice needs a native Codex provider.");
      }
      const providerThread = records.providerThreads.findLast(
        (candidate) =>
          candidate.appThreadId === threadId && candidate.providerInstanceId === instanceId,
      );
      const providerSessionId =
        providerThread?.providerSessionId ?? ProviderSessionId.make(`live-voice:${threadId}`);
      const runtimePolicy = yield* runtimePolicies.resolve({
        thread,
        modelSelection: thread.modelSelection,
      });
      const live = yield* sessions.get(providerSessionId);
      const persistedSession = records.providerSessions.find(
        (candidate) => candidate.id === providerSessionId,
      );
      const runtime = Option.isSome(live)
        ? live.value
        : yield* sessions.open({
            threadId,
            projectId: thread.projectId,
            providerSessionId,
            modelSelection: thread.modelSelection,
            runtimePolicy,
            ...(persistedSession === undefined ? {} : { resumeFromSession: persistedSession }),
          });
      if (runtime.driver !== "codex" || runtime.realtime === undefined) {
        return yield* voiceError(threadId, "Live voice needs a thread on Codex.");
      }
      // Resuming is a no-op when the native thread is already loaded, and
      // reloads it after an app-server restart.
      const loaded =
        providerThread?.nativeThreadRef?.nativeId == null
          ? yield* runtime.ensureThread({
              threadId,
              modelSelection: thread.modelSelection,
              runtimePolicy,
              providerSessionId,
              ...(providerThread === undefined ? {} : { existingProviderThread: providerThread }),
            })
          : yield* runtime.resumeThread({
              providerThread,
              threadId,
              modelSelection: thread.modelSelection,
              runtimePolicy,
            });
      const nativeThreadId = loaded.nativeThreadRef?.nativeId;
      if (nativeThreadId == null) {
        return yield* voiceError(threadId, "The Codex thread has no native id.");
      }
      return {
        projectId: thread.projectId,
        realtime: runtime.realtime,
        providerSessionId,
        recreateThread: runtime.ensureThread({
          threadId,
          modelSelection: thread.modelSelection,
          runtimePolicy,
          providerSessionId,
        }),
        providerThread: loaded,
        nativeThreadId,
      } satisfies Binding;
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.mapError((cause) => voiceError(threadId, "Could not open the Codex thread.", cause)),
      ),
  );

  const bindingFor = Effect.fn("LiveVoiceService.bindingFor")(
    function* (threadId: ThreadId) {
      const voice = voices.get(threadId) ?? { binding: null, call: null, preparedBy: null };
      voices.set(threadId, voice);
      if (voice.binding === null) voice.binding = yield* bind(threadId);
      return { voice, binding: voice.binding };
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            const voice = voices.get(threadId);
            if (voice?.binding === null && voice.call === null) voices.delete(threadId);
          }),
        ),
      ),
  );

  /** Caller holds the thread lock. */
  const closeCall = Effect.fn("LiveVoiceService.closeCall")(function* (
    threadId: ThreadId,
    call: Call,
    error?: string,
  ) {
    const voice = voices.get(threadId);
    if (voice?.call === call) voices.delete(threadId);
    yield* Scope.close(call.scope, Exit.void);
    yield* publishStatus(threadId, call, "closed", error);
  });

  const stopProvider = (threadId: ThreadId, binding: Binding) =>
    binding.realtime.stop({ providerThreadId: binding.nativeThreadId }).pipe(
      Effect.timeoutOrElse({
        duration: STOP_TIMEOUT,
        orElse: () => Effect.fail(voiceError(threadId, "Codex did not confirm the call ended.")),
      }),
      Effect.mapError((cause) => voiceError(threadId, "Could not stop live voice.", cause)),
    );

  /** The call stops being current before anything unwinds, so no update can follow the stop. */
  const endProviderCall = (threadId: ThreadId, binding: Binding, call: Call) =>
    Effect.suspend(() => {
      if (isCurrent(threadId, call)) voices.delete(threadId);
      return Scope.close(call.followers, Exit.void);
    }).pipe(Effect.andThen(stopProvider(threadId, binding)));

  /** The provider ended the call on its own. */
  const endCall = (threadId: ThreadId, call: Call, error?: string) =>
    locks.withLock(
      threadId,
      Effect.suspend(() =>
        isCurrent(threadId, call) ? closeCall(threadId, call, error) : Effect.void,
      ),
    );

  const updateHandoff = (threadId: ThreadId, call: Call, update: HandoffUpdate) =>
    Effect.suspend(() => {
      if (!isCurrent(threadId, call) || call.handoffs.get(update.handoffId)?.done === true)
        return Effect.void;
      call.handoffs.set(update.handoffId, update);
      return publish({ type: "handoff", threadId, callId: call.callId, ...update });
    });

  /** The run a message sits on now, and whether that run took it if it was sent as a steer. */
  const readPlace = Effect.fnUntraced(function* (threadId: ThreadId, messageId: MessageId) {
    const { messages, turnItems } = yield* threads.getThreadRecords(
      threadId,
      ["messages", "turnItems"],
      { messageIds: [messageId], firstUserMessageItemForMessageId: messageId },
    );
    const deliveries = yield* threads.getSteerDeliveries(threadId, turnItems);
    return { runId: messages[0]?.runId ?? null, delivery: deliveries.get(messageId) };
  });

  /** The prompts of a run, and whether it took the ones sent as steers. */
  const readPrompts = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
    const { runs, turnItems } = yield* threads.getThreadRecords(threadId, ["runs", "turnItems"], {
      runIds: [runId],
      turnItemRunIds: [runId],
      turnItemTypes: ["user_message"],
    });
    return {
      run: runs[0],
      messageIds: turnItems.flatMap((item) =>
        item.type === "user_message" ? [item.messageId] : [],
      ),
      deliveries: yield* threads.getSteerDeliveries(threadId, turnItems),
    };
  });

  /**
   * Waits until `done` holds, checking when these messages' steers settle and whenever their rows
   * change. A steer that runs out of retries settles without any event.
   */
  const awaitSteers = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
    messageIds: ReadonlyArray<MessageId>,
    done: Effect.Effect<boolean, Orchestrator.OrchestratorV2Error>,
  ) {
    const afterSequence = yield* threads.getThreadEventSequence(threadId);
    if (yield* done) return;
    yield* Stream.mergeAll(
      [
        ...messageIds.map((messageId) =>
          Stream.fromEffect(threads.awaitActiveSteerDelivery(threadId, { messageId, runId })),
        ),
        threads
          .streamStoredEventsFrom({ threadId, afterSequence, eventType: "turn-item.updated" })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "turn-item.updated" &&
                event.payload.type === "user_message" &&
                messageIds.includes(event.payload.messageId),
            ),
            Stream.map(() => undefined),
          ),
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Stream.mapEffect(() => done),
      Stream.filter((settled) => settled),
      Stream.runHead,
    );
  });

  /**
   * The run that executed a message, once it ends, or "unread" as soon as no run will. A declined
   * or unread steer moves to its own run, and a queued message can move into a running one, so the
   * run it was sent to may not be the run that answers it.
   */
  const awaitExecution = Effect.fnUntraced(function* (
    projectId: ProjectId,
    threadId: ThreadId,
    messageId: MessageId,
  ) {
    while (true) {
      const { runId } = yield* readPlace(threadId, messageId);
      if (runId === null) return null;
      const placeIs = (done: (place: Effect.Success<ReturnType<typeof readPlace>>) => boolean) =>
        awaitSteers(
          threadId,
          runId,
          [messageId],
          readPlace(threadId, messageId).pipe(
            Effect.map((place) => place.runId !== runId || done(place)),
          ),
        );
      const ended = yield* Effect.raceFirst(
        threads.waitForThread({ projectId, threadId, runId, timeoutMs: HANDOFF_WAIT_MS }),
        // The turn can run long after it refused the message, or the message left it.
        placeIs(({ delivery }) => delivery === "undelivered").pipe(Effect.as("left" as const)),
      );
      if (ended !== "left") {
        if (ended.run === null || ended.timedOut) return null;
        yield* placeIs(({ delivery }) => delivery !== "pending").pipe(
          Effect.timeoutOption(HANDOFF_SETTLE_WAIT),
        );
      }
      const place = yield* readPlace(threadId, messageId);
      if (place.runId !== runId) continue;
      if (place.delivery === "undelivered") return "unread" as const;
      if (ended === "left") continue;
      return place.delivery === "pending" ? ("unread" as const) : ended.run;
    }
  });

  const runHandoff = Effect.fn("LiveVoiceService.runHandoff")(function* (
    threadId: ThreadId,
    call: Call,
    binding: Binding,
    handoff: { readonly handoffId: string; readonly request: string },
  ) {
    const config = call.handoffConfig;
    // Deterministic, so a replayed request reuses the run it already started.
    const messageId = liveVoiceHandoffMessageId(threadId, handoff.handoffId);
    if (config !== undefined) {
      const { thread } = yield* threads.getThreadRecords(threadId, []);
      // The orchestrator validates these like any client change; the turn clamps them.
      if (thread.runtimeMode !== config.runtimeMode) {
        yield* threads.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make(`${messageId}:runtime-mode`),
          threadId,
          runtimeMode: config.runtimeMode,
        });
      }
      if (thread.interactionMode !== config.interactionMode) {
        yield* threads.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make(`${messageId}:interaction-mode`),
          threadId,
          interactionMode: config.interactionMode,
        });
      }
    }
    yield* threads.sendToThread({
      projectId: binding.projectId,
      commandId: CommandId.make(messageId),
      threadId,
      messageId,
      text: handoff.request,
      attachments: [],
      ...(config === undefined ? {} : { modelSelection: config.modelSelection }),
      mode: "auto",
      createdBy: "user",
      creationSource: "server",
    });
    yield* updateHandoff(threadId, call, {
      handoffId: handoff.handoffId,
      kind: "handoff",
      text: "T3 is working on that now.",
      done: false,
    });
    const finish = (text: string) =>
      updateHandoff(threadId, call, {
        handoffId: handoff.handoffId,
        kind: "handoff",
        text,
        done: true,
      });
    const executed = yield* awaitExecution(binding.projectId, threadId, messageId).pipe(
      Effect.timeoutOption(HANDOFF_WAIT_MS),
    );
    if (Option.isNone(executed) || executed.value === null)
      return yield* finish("T3 is still working on that. The result will be in the thread.");
    if (executed.value === "unread")
      return yield* finish("T3 did not get to that request. Ask again if you still need it.");
    const run = executed.value;
    const { messages, turnItems } = yield* threads.getProjectThreadRecords(
      { projectId: binding.projectId, threadId },
      ["messages", "turnItems"],
      {
        messageRunIds: [run.id],
        messageRoles: ["assistant"],
        turnItemRunIds: [run.id],
        turnItemTypes: ["assistant_message"],
      },
    );
    const answer = finalAnswer(messages, turnItems);
    if (answer === undefined)
      return yield* finish(
        run.status === "completed"
          ? "T3 finished without a summary."
          : `T3 finished with status ${run.status}.`,
      );
    yield* call.giving.withPermits(1)(
      Effect.suspend(() => {
        // A steer can be confirmed long after its turn ended and was shared as a typed one.
        if (call.knownMessages.has(answer.id))
          return finish(
            "T3 handled that together with the typed request. Its answer is already in this conversation.",
          );
        call.knownMessages.add(answer.id);
        return finish(answer.text.trim());
      }),
    );
  });

  const handleRealtimeEvent = (
    threadId: ThreadId,
    call: Call,
    binding: Binding,
    event: ProviderAdapter.ProviderAdapterRealtimeEvent,
  ): Effect.Effect<void> => {
    if (event.threadId !== binding.nativeThreadId) return Effect.void;
    switch (event.type) {
      case "sdp":
        return Deferred.succeed(call.answer, event.answerSdp).pipe(Effect.asVoid);
      case "transcript": {
        const partial = {
          type: "transcript",
          threadId,
          callId: call.callId,
          role: event.role,
        } as const;
        if (!event.done) return publish({ ...partial, text: event.text, done: false });
        const text = event.text.trim();
        if (text === "") return publish({ ...partial, text: "", done: true });
        call.transcriptSequence += 1;
        const ids = liveVoiceTranscriptIds(call.callId, call.transcriptSequence);
        return threads
          .dispatch({ type: "voice.transcript.append", threadId, role: event.role, text, ...ids })
          .pipe(
            Effect.asVoid,
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to persist a live voice transcript.", { threadId, cause }),
            ),
            Effect.andThen(publish({ ...partial, text, done: true, messageId: ids.messageId })),
          );
      }
      case "item": {
        const handoff = readRealtimeHandoff(event.item);
        if (handoff === null || call.handoffs.has(handoff.handoffId)) return Effect.void;
        call.handoffs.set(handoff.handoffId, {
          handoffId: handoff.handoffId,
          kind: "handoff",
          text: "",
          done: false,
        });
        return runHandoff(threadId, call, binding, handoff).pipe(
          Effect.catchCause((cause) =>
            updateHandoff(threadId, call, {
              handoffId: handoff.handoffId,
              kind: "handoff",
              text: `T3 could not complete that request. ${causeMessage(cause) ?? ""}`.trim(),
              done: true,
            }),
          ),
          Effect.forkIn(call.scope),
          Effect.asVoid,
        );
      }
      case "error":
      case "closed": {
        const message =
          event.type === "error" ? event.message : (event.reason ?? "Codex ended the call.");
        // Before the answer arrives, start() owns cleanup and reports the error.
        return Deferred.fail(call.answer, voiceError(threadId, message)).pipe(
          Effect.flatMap((failedStart) =>
            failedStart
              ? Effect.void
              : endCall(threadId, call, event.type === "error" ? message : undefined).pipe(
                  Effect.forkIn(serviceScope),
                  Effect.asVoid,
                ),
          ),
        );
      }
    }
  };

  const prepare: LiveVoiceServiceShape["prepare"] = Effect.fn("LiveVoiceService.prepare")(
    function* (input) {
      yield* locks.withLock(
        input.threadId,
        Effect.gen(function* () {
          const { voice } = yield* bindingFor(input.threadId);
          if (voice.call === null) voice.preparedBy = input.attemptId;
        }),
      );
      return { prepared: true };
    },
  );

  const configure: LiveVoiceServiceShape["configure"] = Effect.fn("LiveVoiceService.configure")(
    function* (input) {
      return yield* locks.withLock(
        input.threadId,
        Effect.sync(() => {
          const call = voices.get(input.threadId)?.call;
          if (call == null) return { configured: false };
          call.handoffConfig = input.handoffConfig;
          return { configured: true };
        }),
      );
    },
  );

  /**
   * Gives Codex an update for a call that is still current. "refused" means Codex certainly did
   * not take it; without an answer it may have. Neither ends the call.
   */
  const appendToCall = (
    threadId: ThreadId,
    call: Call,
    append: Effect.Effect<void, ProviderAdapter.ProviderAdapterError>,
  ): Effect.Effect<"taken" | "refused" | "unknown"> => {
    const warn = (cause: unknown) =>
      Effect.logWarning("Codex did not confirm an update for a live voice call.", {
        threadId,
        cause,
      });
    return Effect.suspend(() => {
      if (!isCurrent(threadId, call)) return Effect.succeed("refused" as const);
      return append.pipe(
        Effect.as("taken" as const),
        Effect.catch((error) =>
          warn(error).pipe(
            Effect.as(
              error._tag === "ProviderAdapterProtocolError" && error.reason === "outcome_unknown"
                ? ("unknown" as const)
                : ("refused" as const),
            ),
          ),
        ),
        // Giving up only stops the wait. Codex can still have the request.
        Effect.timeoutOrElse({
          duration: APPEND_TIMEOUT,
          orElse: () => warn("No answer in time.").pipe(Effect.as("unknown" as const)),
        }),
        Effect.catchCause((cause) => warn(cause).pipe(Effect.as("unknown" as const))),
      );
    });
  };

  /** Native subagent results reach the call as check-ins it can speak or queue. */
  const followCheckIns = (
    threadId: ThreadId,
    call: Call,
    binding: Binding,
    afterSequence: number,
  ) =>
    threads.streamStoredEventsFrom({ threadId, afterSequence, eventType: "subagent.updated" }).pipe(
      Stream.runForEach(
        Effect.fnUntraced(function* ({ event }) {
          if (event.type !== "subagent.updated") return;
          const subagent = event.payload;
          const handoffId = `subagent:${subagent.id}`;
          if (!FINISHED_SUBAGENT_STATUSES.has(subagent.status) || call.handoffs.has(handoffId))
            return;
          const text = describeCheckIn(subagent);
          const speech = binding.realtime.appendSpeech?.({
            providerThreadId: binding.nativeThreadId,
            text,
          });
          const outcome =
            speech === undefined ? "refused" : yield* appendToCall(threadId, call, speech);
          yield* updateHandoff(threadId, call, {
            handoffId,
            kind: "checkin",
            text,
            done: true,
            // An update that may have been spoken is not worth hearing twice.
            ...(outcome === "refused" ? {} : { deliveredByServer: true }),
          });
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Live voice check-ins stopped.", { threadId, cause }),
      ),
    );

  /** Whether the handoff lane returns this run's answer. It also follows restart continuations. */
  const answersHandoff = Effect.fnUntraced(function* (
    threadId: ThreadId,
    prompts: Effect.Success<ReturnType<typeof readPrompts>>,
  ) {
    const chain = [prompts];
    for (const { run, messageIds, deliveries } of chain) {
      const read = messageIds.some(
        // A steer still pending after its turn ended was not read by it.
        (id) => isLiveVoiceHandoffMessageId(id) && (deliveries.get(id) ?? "read") === "read",
      );
      if (read) return true;
      const source = run?.restartContinuationOfRunId ?? run?.safeguardsContinuationOfRunId;
      if (source !== undefined) chain.push(yield* readPrompts(threadId, source));
    }
    return false;
  });

  /** Gives the call one completed turn, unless a handoff returns its answer. */
  const shareTurn = Effect.fnUntraced(
    function* (
      threadId: ThreadId,
      call: Call,
      binding: Binding,
      appendText: NonNullable<ProviderAdapter.ProviderAdapterRealtime["appendText"]>,
      runId: RunId,
    ) {
      const isPending = (delivery: string) => delivery === "pending";
      const sent = yield* readPrompts(threadId, runId);
      // An unread steer leaves only after the run ends. Until then it looks answered by this run.
      yield* awaitSteers(
        threadId,
        runId,
        sent.messageIds,
        readPrompts(threadId, runId).pipe(
          Effect.map(({ deliveries }) => !Array.from(deliveries.values()).some(isPending)),
        ),
      ).pipe(Effect.timeoutOption(SHARE_SETTLE_WAIT));
      const prompts = yield* readPrompts(threadId, runId);
      const handedOff = yield* answersHandoff(threadId, prompts);
      yield* call.giving.withPermits(1)(
        Effect.gen(function* () {
          // Read last and sent in one piece: undoing or clearing the turn must not leave half of it.
          const records = yield* threads.getThreadRecords(
            threadId,
            ["messages", "runs", "turnItems"],
            {
              messageRunIds: [runId],
              messageRoles: ["user", "assistant"],
              turnItemRunIds: [runId],
              turnItemTypes: ["user_message", "assistant_message"],
            },
          );
          const turn = settledConversation(records, prompts.deliveries).filter(
            ({ id, role }) => !call.knownMessages.has(id) && !(handedOff && role === "assistant"),
          );
          if (turn.length === 0) return;
          const outcome = yield* appendToCall(
            threadId,
            call,
            appendText({
              providerThreadId: binding.nativeThreadId,
              role: "developer",
              text: describeTurn(turn),
            }),
          );
          // Without Codex's word that it has the answer, a handoff that returns it still has to.
          if (outcome === "taken") for (const { id } of turn) call.knownMessages.add(id);
        }),
      );
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not share a finished turn with a live voice call.", {
            threadId,
            cause,
          }),
        ),
      ),
  );

  /**
   * Turns typed during the call reach it once they complete, so the request always arrives with
   * its answer. Spoken phrases have no run, and a handoff returns its own answer.
   */
  const followTypedTurns = (
    threadId: ThreadId,
    call: Call,
    binding: Binding,
    afterSequence: number,
  ) => {
    const { appendText } = binding.realtime;
    if (appendText === undefined) return Effect.void;
    const shared = new Set<RunId>();
    return threads
      .streamStoredEventsFrom({ threadId, afterSequence, eventType: "run.updated" })
      .pipe(
        Stream.runForEach(({ event }) => {
          if (event.type !== "run.updated" || event.payload.status !== "completed")
            return Effect.void;
          const { id } = event.payload;
          if (shared.has(id)) return Effect.void;
          shared.add(id);
          return shareTurn(threadId, call, binding, appendText, id);
        }),
        Effect.catchCause((cause) =>
          Effect.logWarning("Live voice stopped following typed turns.", { threadId, cause }),
        ),
      );
  };

  const startRealtime = Effect.fn("LiveVoiceService.startRealtime")(
    function* (
      threadId: ThreadId,
      binding: Binding,
      input: LiveVoiceStartInput,
      context: ReadonlyArray<LiveVoiceContextMessage>,
    ) {
      const request = {
        offerSdp: input.offerSdp,
        voice: input.voice ?? DEFAULT_LIVE_VOICE,
        ...(context.length === 0
          ? {}
          : { initialItems: context.map(({ role, text }) => ({ role, text })) }),
      };
      const first = yield* Effect.result(
        binding.realtime.start({ ...request, providerThreadId: binding.nativeThreadId }),
      );
      if (first._tag === "Success") return;
      if (!isMissingThreadError(causeMessage(first.failure) ?? "")) return yield* first.failure;
      const providerThread = yield* binding.recreateThread;
      const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
      if (nativeThreadId == null)
        return yield* voiceError(threadId, "The Codex thread has no native id.");
      binding.providerThread = providerThread;
      binding.nativeThreadId = nativeThreadId;
      yield* binding.realtime.start({ ...request, providerThreadId: nativeThreadId });
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.mapError((cause) =>
          voiceError(threadId, "Codex could not start live voice.", cause),
        ),
      ),
  );

  /** Starts the call and waits for its answer, without the context if this Codex refuses that. */
  const negotiate = (
    threadId: ThreadId,
    call: Call,
    binding: Binding,
    input: LiveVoiceStartInput,
    context: ReadonlyArray<LiveVoiceContextMessage>,
  ): Effect.Effect<string, LiveVoiceRpcError> =>
    startRealtime(threadId, binding, input, context).pipe(
      // Codex accepts the request before it checks the items, so a refusal can be either failure.
      Effect.andThen(Effect.suspend(() => Deferred.await(call.answer))),
      Effect.tap(() =>
        Effect.sync(() => {
          for (const { id } of context) call.knownMessages.add(id);
        }),
      ),
      Effect.catchIf(
        (error) => context.length > 0 && isInitialItemsError(error.message),
        Effect.fnUntraced(function* (error) {
          yield* Effect.logWarning("Codex refused the live voice context.", { threadId, error });
          call.answer = yield* Deferred.make<string, LiveVoiceRpcError>();
          return yield* negotiate(threadId, call, binding, input, []);
        }),
      ),
    );

  const readStartup = Effect.fn("LiveVoiceService.readStartup")(
    function* (threadId: ThreadId) {
      // Taken first, so a turn or subagent that ends while the call connects still reaches it.
      const afterSequence = yield* threads.getThreadEventSequence(threadId);
      // One read, so a prompt edited just before its turn completed cannot pass for the one that ran.
      const { messages, runs } = yield* threads.getThreadRecords(threadId, ["messages", "runs"], {
        messageRoles: ["user", "assistant"],
        recentMessageLimit: STARTUP_READ_LIMIT,
      });
      const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
        turnItemRunIds: Array.from(
          new Set(messages.flatMap(({ runId }) => (runId === null ? [] : [runId]))),
        ),
        turnItemTypes: ["user_message", "assistant_message"],
      });
      const deliveries = yield* threads.getSteerDeliveries(threadId, turnItems);
      return { afterSequence, context: startupContext({ messages, runs, turnItems }, deliveries) };
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.mapError((cause) => voiceError(threadId, "Could not read the thread.", cause)),
      ),
  );

  const start: LiveVoiceServiceShape["start"] = Effect.fn("LiveVoiceService.start")(
    function* (input) {
      const threadId = input.threadId;
      return yield* locks.withLock(
        threadId,
        Effect.gen(function* () {
          const previous = voices.get(threadId);
          if (previous?.call != null && previous.binding !== null) {
            const replaced = previous.call;
            yield* endProviderCall(threadId, previous.binding, replaced).pipe(Effect.ignore);
            yield* closeCall(threadId, replaced);
          }
          const { voice, binding } = yield* bindingFor(threadId);
          const { afterSequence, context } = yield* readStartup(threadId);
          const scope = yield* Scope.fork(serviceScope);
          const call: Call = {
            attemptId: input.attemptId,
            callId: yield* random.uuidV4(),
            scope,
            followers: yield* Scope.fork(scope),
            answer: yield* Deferred.make<string, LiveVoiceRpcError>(),
            handoffConfig: input.handoffConfig,
            handoffs: new Map(),
            knownMessages: new Set(),
            giving: yield* Semaphore.make(1),
            status: "starting",
            transcriptSequence: 0,
          };
          voice.preparedBy = null;
          voice.call = call;
          const realtimeEvents = yield* binding.realtime.subscribe.pipe(Scope.provide(call.scope));
          yield* Stream.runForEach(realtimeEvents, (event) =>
            handleRealtimeEvent(threadId, call, binding, event),
          ).pipe(Effect.forkIn(call.scope));
          yield* publishStatus(threadId, call, "starting");
          const answerSdp = yield* negotiate(threadId, call, binding, input, context).pipe(
            Effect.timeoutOrElse({
              duration: ANSWER_TIMEOUT,
              orElse: () =>
                Effect.fail(voiceError(threadId, "Codex did not return a WebRTC answer.")),
            }),
            Effect.tapError((error) =>
              endProviderCall(threadId, binding, call).pipe(
                Effect.ignore,
                Effect.andThen(closeCall(threadId, call, error.message)),
              ),
            ),
          );
          // Like a running turn, a call keeps its provider session and thread loaded.
          yield* sessions
            .keepAlive({
              providerSessionId: binding.providerSessionId,
              providerThreadId: binding.providerThread.id,
              key: `live-voice:${call.callId}`,
            })
            .pipe(Scope.provide(call.scope));
          for (const follow of [followCheckIns, followTypedTurns]) {
            yield* follow(threadId, call, binding, afterSequence).pipe(
              Effect.forkIn(call.followers),
            );
          }
          call.status = "active";
          yield* publishStatus(threadId, call, "active");
          return { callId: call.callId, answerSdp };
        }),
      );
    },
  );

  const stop: LiveVoiceServiceShape["stop"] = Effect.fn("LiveVoiceService.stop")(function* (input) {
    const threadId = input.threadId;
    return yield* locks.withLock(
      threadId,
      Effect.gen(function* () {
        const voice = voices.get(threadId);
        if (voice === undefined) return { stopped: false };
        const { binding, call } = voice;
        if (call === null && voice.preparedBy === input.attemptId) voices.delete(threadId);
        if (binding === null || call?.attemptId !== input.attemptId) return { stopped: false };
        voices.delete(threadId);
        call.status = "stopping";
        yield* publishStatus(threadId, call, "stopping");
        const stopped = yield* Effect.result(endProviderCall(threadId, binding, call));
        const error = stopped._tag === "Failure" ? stopped.failure : undefined;
        yield* closeCall(threadId, call, error?.message);
        if (error !== undefined) return yield* error;
        return { stopped: true };
      }),
    );
  });

  const subscribe: LiveVoiceServiceShape["subscribe"] = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(events);
      const snapshot: LiveVoiceEvent = {
        type: "snapshot",
        calls: Array.from(voices).flatMap(([threadId, { call }]) =>
          call === null
            ? []
            : [
                {
                  threadId,
                  callId: call.callId,
                  status: call.status,
                  handoffs: Array.from(call.handoffs.values()).filter(({ text }) => text !== ""),
                },
              ],
        ),
      };
      return Stream.concat(Stream.make(snapshot), Stream.fromSubscription(subscription));
    }),
  );

  return LiveVoiceService.of({ prepare, configure, start, stop, subscribe });
});

export const layer = Layer.effect(LiveVoiceService, make);
