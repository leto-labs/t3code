import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  liveVoiceHandoffMessageId,
  liveVoiceTranscriptIds,
  type LiveVoiceEvent,
  type LiveVoiceHandoffConfig,
  MessageId,
  NodeId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import type * as Types from "effect/Types";

import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Calls from "../../testkit/story/Calls.ts";
import * as StubAdapter from "../../testkit/story/StubAdapter.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as LiveVoiceService from "./LiveVoiceService.ts";

const threadId = ThreadId.make("thread-voice");
const projectId = ProjectId.make("project-voice");
const nativeThreadId = "native:codex:thread-voice:1";
const voiceSessionId = ProviderSessionId.make(`live-voice:${threadId}`);

const handoffConfig = (
  instanceId: string,
  runtimeMode: LiveVoiceHandoffConfig["runtimeMode"],
): LiveVoiceHandoffConfig => ({
  modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model: `${instanceId}-model` },
  runtimeMode,
  interactionMode: "default",
});

const makeHarness = Effect.gen(function* () {
  const realtimeEvents = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterRealtimeEvent>();
  const sent: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
  const counts = { opens: 0, ensures: 0, starts: 0, stops: 0 };
  let failingStops = 0;
  let staleThreads = 0;
  let turnGate: Deferred.Deferred<void> | undefined;
  /** What the agent does with a prompt, by its text. It passes the tests otherwise. */
  const script = {
    replies: new Map<
      string,
      ReadonlyArray<{ text: string; phase?: "commentary" | "final_answer" }>
    >(),
    endings: new Map<string, "failed" | "interrupted">(),
    steer: "reads" as
      | "reads"
      | "declines"
      | "declines late"
      | "never reads"
      | "drops"
      | "refuses"
      | "reads late",
    /** Runs once, right after the call's start has read the thread's recent messages. */
    afterHistoryRead: undefined as Effect.Effect<void> | undefined,
    /** Fails reads of a single steer's row until `failed` reaches `until`. */
    steerReads: { failed: 0, until: 0 },
  };
  const steered = yield* Queue.unbounded<string>();
  const lateSteer = yield* Deferred.make<void>();
  const starts: Array<Parameters<ProviderAdapter.ProviderAdapterRealtime["start"]>[0]> = [];
  const appended = yield* Queue.unbounded<{
    readonly lane: "speech" | "text";
    readonly role?: string | undefined;
    readonly text: string;
  }>();
  const emit = (event: ProviderAdapter.ProviderAdapterRealtimeEvent) =>
    PubSub.publish(realtimeEvents, event);
  // Tests replace a method to change how Codex behaves.
  const realtime: Types.Mutable<ProviderAdapter.ProviderAdapterRealtime> = {
    subscribe: PubSub.subscribe(realtimeEvents).pipe(Effect.map(Stream.fromSubscription)),
    start: (input) =>
      Effect.suspend(() => {
        if (input.providerThreadId === nativeThreadId && staleThreads > 0) {
          staleThreads -= 1;
          return Effect.fail(
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: ProviderDriverKind.make("codex"),
              detail: `thread not found: ${nativeThreadId}`,
            }),
          );
        }
        counts.starts += 1;
        starts.push(input);
        return emit({
          type: "sdp",
          threadId: input.providerThreadId,
          answerSdp: `answer-${counts.starts}`,
        });
      }),
    stop: () =>
      Effect.suspend(() => {
        counts.stops += 1;
        if (failingStops === 0) return Effect.void;
        failingStops -= 1;
        return Effect.fail(
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: ProviderDriverKind.make("codex"),
            detail: "realtime/stop rejected",
          }),
        );
      }),
    appendText: ({ role, text }) =>
      Queue.offer(appended, { lane: "text", role, text }).pipe(Effect.asVoid),
    appendSpeech: ({ text }) => Queue.offer(appended, { lane: "speech", text }).pipe(Effect.asVoid),
  };
  const calls = Calls.make(Quiescence.makeController().tracker);
  const adapters = ["codex", "claude"].map((key) => {
    const adapter = StubAdapter.make({
      key,
      config: { driver: key === "claude" ? "claudeAgent" : key, uniqueNativeThreadIds: true },
      calls,
      turns: new Map(),
    });
    return {
      ...adapter,
      openSession: (input) =>
        adapter.openSession(input).pipe(
          Effect.flatMap((runtime) =>
            Effect.gen(function* () {
              const providerEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
              const sessionScope = yield* Effect.scope;
              const held = new Map<ProviderTurnId, ReadonlyArray<Fiber.Fiber<unknown>>>();
              counts.opens += 1;
              return {
                ...runtime,
                realtime,
                events: Stream.fromQueue(providerEvents),
                ensureThread: (input) =>
                  runtime.ensureThread(input).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        counts.ensures += 1;
                      }),
                    ),
                  ),
                applyThreadTitle: () => Effect.void,
                unloadThread: () => Effect.void,
                interruptTurn: ({ providerThread, providerTurnId }) =>
                  Effect.andThen(
                    Effect.forEach(held.get(providerTurnId) ?? [], Fiber.interrupt, {
                      discard: true,
                    }),
                    Queue.offer(providerEvents, {
                      type: "turn.terminal",
                      driver: runtime.driver,
                      providerThreadId: providerThread.id,
                      providerTurnId,
                      runOrdinal: 1,
                      status: "interrupted",
                      failure: null,
                      threadDisposition: "reusable",
                    }),
                  ).pipe(Effect.asVoid),
                steerTurn: Effect.fn("LiveVoiceTest.steerTurn")(function* (turn) {
                  yield* Queue.offer(steered, turn.message.text);
                  if (script.steer === "declines late") yield* Deferred.await(lateSteer);
                  if (script.steer.startsWith("declines")) {
                    return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                      driver: runtime.driver,
                      providerThreadId: turn.providerThread.id,
                      providerTurnId: turn.providerTurnId,
                    });
                  }
                  const update = (status: "pending" | "completed" | "cancelled") =>
                    Queue.offer(providerEvents, {
                      type: "steer.updated",
                      driver: runtime.driver,
                      threadId,
                      runId: turn.runId,
                      messageId: turn.message.messageId,
                      status,
                    });
                  // A provider that does not report reads only answers the request, here late.
                  if (script.steer === "reads late") return yield* Deferred.await(lateSteer);
                  if (script.steer !== "reads") yield* update("pending");
                  if (script.steer === "drops") yield* update("cancelled");
                  if (script.steer === "refuses") {
                    // Adapters stop waiting for a refused steer by marking it completed.
                    yield* update("completed");
                    return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
                      driver: runtime.driver,
                      providerThreadId: turn.providerThread.id,
                      providerTurnId: turn.providerTurnId,
                      cause: "turn/steer failed",
                    });
                  }
                }),
                startTurn: Effect.fn("LiveVoiceTest.startTurn")(function* (turn) {
                  sent.push(turn);
                  const at = yield* DateTime.now;
                  const providerTurnId = ProviderTurnId.make(`turn:${turn.attemptId}`);
                  yield* Queue.offer(providerEvents, {
                    type: "provider_turn.updated",
                    driver: runtime.driver,
                    providerTurn: {
                      id: providerTurnId,
                      providerThreadId: turn.providerThread.id,
                      nodeId: turn.rootNodeId,
                      runAttemptId: turn.attemptId,
                      nativeTurnRef: null,
                      ordinal: turn.providerTurnOrdinal,
                      status: "running",
                      startedAt: at,
                      completedAt: null,
                    },
                  });
                  // A prompt handed to another provider carries the earlier conversation in front.
                  const prompt = Array.from(script.replies.keys()).find((text) =>
                    turn.message.text.endsWith(text),
                  );
                  const replies = script.replies.get(prompt ?? "") ?? [{ text: "The tests pass." }];
                  const scope = { threadId, runId: turn.runId, nodeId: turn.rootNodeId };
                  const terminal = {
                    type: "turn.terminal",
                    driver: runtime.driver,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId,
                    runOrdinal: turn.runOrdinal,
                    threadDisposition: "reusable",
                  } as const;
                  const ending = script.endings.get(turn.message.text);
                  const finish = Queue.offerAll(providerEvents, [
                    ...replies.flatMap(
                      (
                        { text, phase },
                        index,
                      ): ReadonlyArray<ProviderAdapter.ProviderAdapterEvent> => {
                        const messageId = MessageId.make(`answer:${turn.runId}:${index}`);
                        return [
                          {
                            type: "message.updated",
                            driver: runtime.driver,
                            message: {
                              ...scope,
                              id: messageId,
                              role: "assistant",
                              text,
                              attachments: [],
                              streaming: false,
                              createdBy: "agent",
                              creationSource: "provider",
                              createdAt: at,
                              updatedAt: at,
                            },
                          },
                          {
                            type: "turn_item.updated",
                            driver: runtime.driver,
                            turnItem: {
                              ...scope,
                              id: TurnItemId.make(`item:${messageId}`),
                              providerThreadId: turn.providerThread.id,
                              providerTurnId,
                              nativeItemRef: null,
                              parentItemId: null,
                              ordinal: turn.runOrdinal * 100 + index + 1,
                              type: "assistant_message",
                              ...(phase === undefined ? {} : { phase }),
                              status: "completed",
                              title: null,
                              messageId,
                              text,
                              streaming: false,
                              startedAt: at,
                              completedAt: at,
                              updatedAt: at,
                            },
                          },
                        ];
                      },
                    ),
                    ending === "failed"
                      ? {
                          ...terminal,
                          status: "failed",
                          failureItemOrdinal: turn.runOrdinal * 100 + 99,
                          failure: {
                            class: "provider_error",
                            message: "The model failed.",
                            code: null,
                            retryable: false,
                          },
                        }
                      : { ...terminal, status: ending ?? "completed", failure: null },
                  ]);
                  yield* turnGate === undefined
                    ? finish
                    : Deferred.await(turnGate).pipe(
                        Effect.andThen(finish),
                        Effect.forkIn(sessionScope),
                        Effect.map((fiber) => held.set(providerTurnId, [fiber])),
                      );
                }),
              } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
            }),
          ),
        ),
    } satisfies ProviderAdapter.ProviderAdapter["Service"];
  });
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerServerSettings = ServerSettings.layerTest({
    promptSuggestionsEnabled: false,
    providerInstances: Object.fromEntries(
      adapters.map(({ instanceId, driver }) => [instanceId, { driver, enabled: true }]),
    ),
  }).pipe(Layer.orDie);
  const runtime = yield* Layer.build(
    LiveVoiceService.layer.pipe(
      Layer.provide(
        Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.map(ThreadManagementService.ThreadManagementService, (threads) =>
            ThreadManagementService.ThreadManagementService.of({
              ...threads,
              getThreadRecords: (id, fields, filter) =>
                threads.getThreadRecords(id, fields, filter).pipe(
                  Effect.tap(() => {
                    const hook = script.afterHistoryRead;
                    if (hook === undefined || filter?.recentMessageLimit === undefined)
                      return Effect.void;
                    script.afterHistoryRead = undefined;
                    return hook;
                  }),
                ),
            }),
          ),
        ),
      ),
      Layer.provideMerge(
        ProviderReplayHarness.layerWithRegistry(
          { name: "live-voice" },
          ProviderAdapterRegistry.layerFromAdapters(adapters),
          {
            layerServerSettings,
            databaseLayer: layerDatabase,
            wrapProjectionStore: (store) => ({
              ...store,
              getTurnItem: (input) =>
                store.getTurnItem(input).pipe(
                  Effect.filterOrFail(
                    (item) => {
                      const { steerReads } = script;
                      if (item?.type !== "user_message" || steerReads.failed >= steerReads.until)
                        return true;
                      steerReads.failed += 1;
                      return false;
                    },
                    () => new ProjectionStore.ProjectionStoreReadError({ threadId }),
                  ),
                ),
            }),
          },
        ),
      ),
      Layer.provideMerge(layerServerSettings),
      Layer.provideMerge(layerDatabase),
      Layer.provide(NodeCrypto.layer),
    ),
  );
  const orchestrator = Context.get(runtime, Orchestrator.OrchestratorV2);
  const eventSink = Context.get(runtime, EventSink.EventSinkV2);
  const sessions = Context.get(runtime, ProviderSessionManager.ProviderSessionManagerV2);
  const effectWorker = Context.get(runtime, EffectWorker.OrchestrationEffectWorkerV2);
  const settings = Context.get(runtime, ServerSettings.ServerSettingsService);
  const effectOutbox = Context.get(runtime, EffectOutbox.EffectOutboxV2);
  const sql = Context.get(runtime, SqlClient.SqlClient);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-voice-thread"),
    threadId,
    projectId,
    title: "Voice call",
    modelSelection: handoffConfig("codex", "approval-required").modelSelection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const sequence = yield* eventSink.latestSequence({ threadId });
  const transcripts = Stream.filterMap(
    eventSink.stream({ threadId, afterSequence: sequence, eventType: "turn-item.updated" }),
    ({ event }) =>
      event.type === "turn-item.updated" && event.payload.runId === null
        ? Result.succeed(event.payload)
        : Result.failVoid,
  );
  const awaitTurnEnd = eventSink.stream({ threadId, eventType: "run.updated" }).pipe(
    Stream.takeUntil(
      ({ event }) => event.type === "run.updated" && event.payload.completedAt !== null,
    ),
    Stream.runDrain,
  );
  let written = 0;
  /** Adds a spoken phrase, or another message without a run, to the thread's history. */
  const addMessage = Effect.fnUntraced(function* (
    message: Pick<OrchestrationV2ConversationMessage, "role" | "text"> &
      Partial<OrchestrationV2ConversationMessage>,
  ) {
    written += 1;
    const at = DateTime.makeUnsafe(written * 1_000);
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`history-${written}`),
          type: "message.updated",
          threadId,
          occurredAt: at,
          payload: {
            id: MessageId.make(`voice:earlier-call:${written}`),
            threadId,
            runId: null,
            nodeId: null,
            attachments: [],
            streaming: false,
            createdBy: message.role === "user" ? "user" : "agent",
            creationSource: "web",
            createdAt: at,
            updatedAt: at,
            ...message,
          },
        },
      ],
    });
  });
  return {
    service: Context.get(runtime, LiveVoiceService.LiveVoiceService),
    realtime,
    starts,
    appended,
    addMessage,
    script,
    effectOutbox,
    sql,
    steered,
    /** Waits until a turn has ended, whatever its status. */
    awaitTurnEnd,
    /** Answers a steer that `declines late` or `reads late`. */
    answerSteer: Deferred.succeed(lateSteer, undefined).pipe(Effect.asVoid),
    /** Types a message into the running turn. */
    steer: Effect.fnUntraced(function* (text: string) {
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`steer:${text}`),
        threadId,
        messageId: MessageId.make(`steer:${text}`),
        text,
        attachments: [],
        dispatchMode: {
          type: "steer_active",
          targetRunId: runs.find((run) => run.status === "running")!.id,
        },
        createdBy: "user",
        creationSource: "web",
      });
    }),
    /** Moves the queued message to another provider and into the running turn, which restarts it. */
    restartWithQueued: Effect.fnUntraced(function* (instanceId: string) {
      const queued = yield* eventSink.stream({ threadId, eventType: "run.created" }).pipe(
        Stream.filter(({ event }) => event.type === "run.created" && event.payload.ordinal === 2),
        Stream.runHead,
      );
      assert.isTrue(Option.isSome(queued));
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      const queuedRun = runs.find((run) => run.status === "queued")!;
      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("edit-provider"),
        threadId,
        runId: queuedRun.id,
        text: "And lint",
        modelSelection: handoffConfig(instanceId, "approval-required").modelSelection,
      });
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("send-now"),
        threadId,
        queuedRunId: queuedRun.id,
        targetRunId: runs.find((run) => run.status === "running")!.id,
      });
    }),
    setProviderEnabled: Effect.fnUntraced(function* (instanceId: string, enabled: boolean) {
      const { providerInstances } = yield* settings.getSettings;
      const key = ProviderInstanceId.make(instanceId);
      yield* settings.updateSettings({
        providerInstances: {
          ...providerInstances,
          [key]: { ...providerInstances[key]!, enabled },
        },
      });
    }),
    /** Saves a finished spoken phrase the way a call does, in its place in the thread. */
    say: (text: string) =>
      orchestrator.dispatch({
        type: "voice.transcript.append",
        threadId,
        role: "user",
        text,
        ...liveVoiceTranscriptIds("earlier-call", text.length),
      }),
    editQueued: Effect.fnUntraced(function* (text: string) {
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make(`edit:${text}`),
        threadId,
        runId: runs.find((run) => run.status === "queued")!.id,
        text,
      });
    }),
    stopRunning: Effect.gen(function* () {
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop-running"),
        threadId,
        runId: runs.find((run) => run.status === "running")!.id,
      });
    }),
    /** Types a message in the thread and waits until its run gets that far. */
    type: Effect.fnUntraced(function* (
      text: string,
      until: "running" | "queued" | "ended" = "ended",
    ) {
      const afterSequence = yield* eventSink.latestSequence({ threadId });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`typed:${text}`),
        threadId,
        messageId: MessageId.make(`typed:${text}`),
        text,
        attachments: [],
        dispatchMode: { type: until === "queued" ? "queue_after_active" : "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      if (until === "queued") return;
      // A turn takes steers only once the provider reports it running, after its run does.
      yield* eventSink.stream({ threadId, afterSequence }).pipe(
        Stream.takeUntil(({ event }) =>
          until === "running"
            ? event.type === "provider-turn.updated" && event.payload.status === "running"
            : event.type === "run.updated" &&
              event.payload.userMessageId === `typed:${text}` &&
              event.payload.completedAt !== null,
        ),
        Stream.runDrain,
      );
      if (until === "ended") yield* effectWorker.drain();
    }),
    /** Rewrites the latest run, as undoing or clearing the thread does. */
    changeLatestRun: Effect.fnUntraced(function* (change: Partial<OrchestrationV2Run>) {
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`change:${run.id}`),
            type: "run.updated",
            threadId,
            occurredAt: run.requestedAt,
            payload: { ...run, ...change },
          },
        ],
      });
    }),
    /** Ends a native subagent, which reaches the call as a check-in. */
    finishSubagent: Effect.fnUntraced(function* (eventId: string) {
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(eventId),
            type: "subagent.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: NodeId.make("subagent-1"),
              threadId,
              runId: null,
              parentNodeId: NodeId.make("voice-parent"),
              title: "Reviewer",
              status: "completed",
              result: "Looks good.",
              origin: "provider_native",
              createdBy: "agent",
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: ProviderInstanceId.make("codex"),
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: null,
              prompt: "Review it",
              model: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
    }),
    /** Asks T3 for work by voice. */
    ask: (handoffId: string, request: string) =>
      emit({
        type: "item",
        threadId: nativeThreadId,
        item: { type: "handoff_request", handoff_id: handoffId, input_transcript: request },
      }),
    /** Keeps later turns running until the returned effect runs. */
    holdTurns: Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      turnGate = gate;
      return Deferred.succeed(gate, undefined).pipe(Effect.asVoid);
    }),
    orchestrator,
    eventSink,
    sessions,
    counts,
    transcripts,
    sent,
    emit,
    failNextStop: () => {
      failingStops += 1;
    },
    loseNativeThread: () => {
      staleThreads += 1;
    },
  };
});

/** Resolves once subscribed, so later events cannot be missed. */
const collect = (service: LiveVoiceService.LiveVoiceServiceShape) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<LiveVoiceEvent>();
    yield* service.subscribe.pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkScoped,
    );
    const snapshot = yield* Queue.take(events);
    return { events, snapshot };
  });

const takeUntil = (events: Queue.Queue<LiveVoiceEvent>, done: (event: LiveVoiceEvent) => boolean) =>
  Stream.fromQueue(events).pipe(Stream.takeUntil(done), Stream.runCollect);

const offerSdp = "v=0\r\n";
const attemptId = "92df7d1b-606b-4495-8cee-01a98ed8bee5";
const secondAttemptId = "c2469531-645e-47b6-9e83-259d65a2dde4";
const attempt = { threadId, attemptId };
const secondAttempt = { threadId, attemptId: secondAttemptId };

it.effect("prepare opens the provider thread once and start reuses it", () =>
  Effect.gen(function* () {
    const { service, counts } = yield* makeHarness;
    yield* service.prepare(attempt);
    const started = yield* service.start({ ...attempt, offerSdp });
    assert.equal(started.answerSdp, "answer-1");
    assert.deepEqual({ opens: counts.opens, ensures: counts.ensures }, { opens: 1, ensures: 1 });
    assert.deepEqual(yield* service.stop(attempt), { stopped: true });
    assert.equal(counts.stops, 1);
    assert.deepEqual(yield* service.stop(attempt), { stopped: false });
  }).pipe(Effect.scoped),
);

it.effect("another device can cancel preparation without stopping the current call", () =>
  Effect.gen(function* () {
    const { service, counts } = yield* makeHarness;
    const first = yield* service.start({ ...attempt, offerSdp });
    yield* service.prepare(secondAttempt);
    assert.deepEqual(yield* service.stop(secondAttempt), { stopped: false });
    assert.equal(counts.stops, 0);
    assert.deepEqual((yield* collect(service)).snapshot, {
      type: "snapshot",
      calls: [{ threadId, callId: first.callId, status: "active", handoffs: [] }],
    });

    yield* service.start({ ...secondAttempt, offerSdp });
    assert.deepEqual(yield* service.stop(attempt), { stopped: false });
    assert.equal(counts.stops, 1);
    assert.deepEqual(yield* service.stop(secondAttempt), { stopped: true });
  }).pipe(Effect.scoped),
);

it.effect("a reconnecting subscriber receives the live call in its snapshot", () =>
  Effect.gen(function* () {
    const { service } = yield* makeHarness;
    const first = yield* collect(service);
    assert.deepEqual(first.snapshot, { type: "snapshot", calls: [] });
    const started = yield* service.start({ ...attempt, offerSdp });
    const statuses = yield* takeUntil(
      first.events,
      (event) => event.type === "status" && event.status === "active",
    );
    assert.deepEqual(
      statuses.map((event) => (event.type === "status" ? event.status : event.type)),
      ["starting", "active"],
    );
    const reconnected = yield* collect(service);
    assert.deepEqual(reconnected.snapshot, {
      type: "snapshot",
      calls: [{ threadId, callId: started.callId, status: "active", handoffs: [] }],
    });
  }).pipe(Effect.scoped),
);

it.effect("stopping and starting again returns the new call's answer", () =>
  Effect.gen(function* () {
    const { service } = yield* makeHarness;
    const first = yield* service.start({ ...attempt, offerSdp });
    yield* service.stop(attempt);
    const second = yield* service.start({ ...secondAttempt, offerSdp });
    assert.equal(second.answerSdp, "answer-2");
    assert.notEqual(second.callId, first.callId);
  }).pipe(Effect.scoped),
);

it.effect("a failed provider stop still closes the call and allows a fresh start", () =>
  Effect.gen(function* () {
    const { service, failNextStop } = yield* makeHarness;
    const { events } = yield* collect(service);
    const first = yield* service.start({ ...attempt, offerSdp });
    failNextStop();
    const stopped = yield* Effect.flip(service.stop(attempt));
    assert.include(stopped.message, "realtime/stop rejected");
    const closed = (yield* takeUntil(
      events,
      (event) => event.type === "status" && event.status === "closed",
    )).at(-1);
    assert.deepInclude(closed, { callId: first.callId, status: "closed" });
    assert.deepEqual((yield* collect(service)).snapshot, { type: "snapshot", calls: [] });
    const second = yield* service.start({ ...secondAttempt, offerSdp });
    assert.equal(second.answerSdp, "answer-2");
  }).pipe(Effect.scoped),
);

it.effect("persists repeated phrases as separate transcript rows", () =>
  Effect.gen(function* () {
    const { service, emit, transcripts } = yield* makeHarness;
    yield* service.start({ ...attempt, offerSdp });
    yield* emit({
      type: "transcript",
      threadId: nativeThreadId,
      role: "user",
      text: "yes",
      done: true,
    });
    yield* emit({
      type: "transcript",
      threadId: "another-thread",
      role: "user",
      text: "yes",
      done: true,
    });
    yield* emit({
      type: "transcript",
      threadId: nativeThreadId,
      role: "user",
      text: "yes",
      done: true,
    });
    const [first, second] = yield* transcripts.pipe(Stream.take(2), Stream.runCollect);
    assert.deepInclude(first, { type: "user_message", threadId, text: "yes" });
    assert.deepInclude(second, { type: "user_message", threadId, text: "yes" });
    assert.notEqual(first?.id, second?.id);
  }).pipe(Effect.scoped),
);

it.effect("runs a repeated handoff request once and publishes its result once", () =>
  Effect.gen(function* () {
    const { service, emit, sent } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    const request = {
      type: "handoff_request",
      handoff_id: "handoff-1",
      input_transcript: "Run the tests",
    };
    yield* emit({ type: "item", threadId: nativeThreadId, item: request });
    yield* emit({ type: "item", threadId: nativeThreadId, item: request });
    const handoffs = (yield* takeUntil(
      events,
      (event) => event.type === "handoff" && event.done,
    )).filter((event) => event.type === "handoff");
    assert.deepEqual(
      handoffs.map((event) => [event.text, event.done]),
      [
        ["T3 is working on that now.", false],
        ["The tests pass.", true],
      ],
    );
    assert.equal(sent.length, 1);
    const reconnected = yield* collect(service);
    assert.deepEqual(
      reconnected.snapshot.type === "snapshot" ? reconnected.snapshot.calls[0]?.handoffs : null,
      [{ handoffId: "handoff-1", kind: "handoff", text: "The tests pass.", done: true }],
    );
  }).pipe(Effect.scoped),
);

it.effect("a provider error ends the call for every subscriber", () =>
  Effect.gen(function* () {
    const { service, emit } = yield* makeHarness;
    const { events } = yield* collect(service);
    const started = yield* service.start({ ...attempt, offerSdp });
    yield* emit({ type: "error", threadId: nativeThreadId, message: "session expired" });
    const closed = (yield* takeUntil(
      events,
      (event) => event.type === "status" && event.status === "closed",
    )).at(-1);
    assert.deepEqual(closed, {
      type: "status",
      threadId,
      callId: started.callId,
      status: "closed",
      error: "session expired",
    });
  }).pipe(Effect.scoped),
);

it.effect("the next handoff uses the provider and permissions configured during the call", () =>
  Effect.gen(function* () {
    const { service, emit, sent, orchestrator } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* service.start({
      ...attempt,
      offerSdp,
      handoffConfig: handoffConfig("codex", "approval-required"),
    });
    const handoff = (handoffId: string) =>
      emit({
        type: "item",
        threadId: nativeThreadId,
        item: { type: "handoff_request", handoff_id: handoffId, input_transcript: "Fix it" },
      }).pipe(Effect.andThen(takeUntil(events, (event) => event.type === "handoff" && event.done)));
    yield* handoff("handoff-1");
    assert.deepEqual(
      yield* service.configure({
        threadId,
        handoffConfig: handoffConfig("claude", "full-access"),
      }),
      { configured: true },
    );
    yield* handoff("handoff-2");
    assert.deepEqual(
      sent.map((input) => [input.modelSelection.instanceId, input.runtimePolicy.runtimeMode]),
      [
        ["codex", "approval-required"],
        ["claude", "full-access"],
      ],
    );
    const { thread } = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(thread.runtimeMode, "full-access");
  }).pipe(Effect.scoped),
);

it.effect("publishes partial phrases live and saves only the finished phrase", () =>
  Effect.gen(function* () {
    const { service, emit, transcripts: persisted } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    yield* emit({
      type: "transcript",
      threadId: nativeThreadId,
      role: "assistant",
      text: "Hel",
      done: false,
    });
    yield* emit({
      type: "transcript",
      threadId: nativeThreadId,
      role: "assistant",
      text: "lo",
      done: false,
    });
    yield* emit({
      type: "transcript",
      threadId: nativeThreadId,
      role: "assistant",
      text: "Hello",
      done: true,
    });
    const transcripts = (yield* takeUntil(
      events,
      (event) => event.type === "transcript" && event.done,
    )).filter((event) => event.type === "transcript");
    assert.deepEqual(
      transcripts.map((event) => [event.text, event.done]),
      [
        ["Hel", false],
        ["lo", false],
        ["Hello", true],
      ],
    );
    const [saved] = yield* persisted.pipe(Stream.take(1), Stream.runCollect);
    assert.deepInclude(saved, {
      type: "assistant_message",
      text: "Hello",
    });
    assert.equal(
      saved?.type === "assistant_message" ? saved.messageId : null,
      transcripts.at(-1)?.messageId,
    );
  }).pipe(Effect.scoped),
);

it.effect("recreates a native thread the app-server lost and retries the start", () =>
  Effect.gen(function* () {
    const { service, counts, loseNativeThread } = yield* makeHarness;
    loseNativeThread();
    const started = yield* service.start({ ...attempt, offerSdp });
    assert.equal(started.answerSdp, "answer-1");
    assert.equal(counts.ensures, 2);
  }).pipe(Effect.scoped),
);

it.effect("keeps the provider session alive only while the call is live", () =>
  Effect.gen(function* () {
    const { service, sessions } = yield* makeHarness;
    yield* service.start({ ...attempt, offerSdp });
    yield* TestClock.adjust("3 minutes");
    assert.isTrue(yield* sessions.isLive(voiceSessionId));
    yield* service.stop(attempt);
    yield* TestClock.adjust("3 minutes");
    assert.isFalse(yield* sessions.isLive(voiceSessionId));
  }).pipe(Effect.scoped),
);

const codexError = (detail: string) =>
  new ProviderAdapter.ProviderAdapterProtocolError({
    driver: ProviderDriverKind.make("codex"),
    detail,
  });

/** The requests and answers in one shared turn, without the note that says it is only context. */
const partsOf = ({ text }: { readonly text: string }) => text.split("\n\n").slice(1);
const turn = (request: string, answer = "The tests pass.") => [
  `Request: ${request}`,
  `Answer: ${answer}`,
];
const handoffResult = (events: Queue.Queue<LiveVoiceEvent>) =>
  takeUntil(events, (event) => event.type === "handoff" && event.done).pipe(
    Effect.map((taken) => {
      const last = taken.at(-1);
      return last?.type === "handoff" ? last.text : null;
    }),
  );

/** Advances the clock in steps until `effect` completes, for work that waits on real writes too. */
const asTimePasses = <A, E, R>(step: Duration.Input, effect: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(effect, TestClock.adjust(step).pipe(Effect.forever));

it.effect("starts Codex with the conversation the thread shows, oldest first", () =>
  Effect.gen(function* () {
    const { service, starts, addMessage, type, script } = yield* makeHarness;
    script.replies.set("Fix the build", [
      { text: "Looking at the logs.", phase: "commentary" },
      { text: "The build passes.", phase: "final_answer" },
      { text: "Cleaning up.", phase: "commentary" },
    ]);
    yield* type("Fix the build");
    yield* addMessage({ role: "assistant", text: "  " });
    yield* addMessage({ role: "user", text: "Ship it" });
    yield* addMessage({
      id: liveVoiceHandoffMessageId(threadId, "handoff-0"),
      role: "user",
      text: "Ship it",
    });
    yield* addMessage({ role: "assistant", text: "Shipp", streaming: true });
    yield* service.start({ ...attempt, offerSdp });
    assert.deepEqual(starts[0]?.initialItems, [
      { role: "user", text: "Fix the build" },
      { role: "assistant", text: "The build passes." },
      { role: "user", text: "Ship it" },
    ]);
  }).pipe(Effect.scoped),
);

it.effect.each(["failed", "interrupted", "cancelled", "rolled_back"] as const)(
  "starts Codex without a turn that is %s",
  (status) =>
    Effect.gen(function* () {
      const { service, starts, type, changeLatestRun } = yield* makeHarness;
      yield* type("Fix the build");
      yield* changeLatestRun({ status });
      yield* service.start({ ...attempt, offerSdp });
      assert.isUndefined(starts[0]?.initialItems);
    }).pipe(Effect.scoped),
);

it.effect("leaves out what the user cleared before the call, spoken or typed", () =>
  Effect.gen(function* () {
    const { service, starts, type, say, addMessage, changeLatestRun } = yield* makeHarness;
    yield* say("Old phrase");
    yield* type("Old topic");
    yield* type("New topic");
    yield* changeLatestRun({ freshContext: true });
    yield* say("A phrase after clearing");
    // Imported history has no run either, and nothing says it came after the clear.
    yield* addMessage({ id: MessageId.make("imported:1"), role: "user", text: "Imported" });
    yield* service.start({ ...attempt, offerSdp });
    assert.deepEqual(starts[0]?.initialItems, [
      { role: "user", text: "New topic" },
      { role: "assistant", text: "The tests pass." },
      { role: "user", text: "A phrase after clearing" },
    ]);
  }).pipe(Effect.scoped),
);

it.effect("a running or queued prompt reaches the call once, as it was when it ran", () =>
  Effect.gen(function* () {
    const { service, starts, type, holdTurns, appended, editQueued } = yield* makeHarness;
    const release = yield* holdTurns;
    yield* type("Run the tests", "running");
    yield* type("Check the tpyes", "queued");
    yield* service.start({ ...attempt, offerSdp });
    assert.isUndefined(starts[0]?.initialItems);
    yield* editQueued("Check the types");
    yield* release;
    assert.deepEqual((yield* Queue.takeN(appended, 2)).map(partsOf), [
      turn("Run the tests"),
      turn("Check the types"),
    ]);
  }).pipe(Effect.scoped),
);

it.effect("a prompt edited while the call starts is not mistaken for the one that ran", () =>
  Effect.gen(function* () {
    const { service, starts, type, holdTurns, appended, editQueued, script, eventSink } =
      yield* makeHarness;
    const release = yield* holdTurns;
    yield* type("Run the tests", "running");
    yield* type("Check the tpyes", "queued");
    script.afterHistoryRead = Effect.gen(function* () {
      yield* editQueued("Check the types");
      yield* release;
      yield* eventSink.stream({ threadId, eventType: "run.updated" }).pipe(
        Stream.filter(({ event }) => event.type === "run.updated" && event.payload.ordinal === 2),
        Stream.takeUntil(
          ({ event }) => event.type === "run.updated" && event.payload.status === "completed",
        ),
        Stream.runDrain,
      );
    }).pipe(Effect.orDie);
    yield* service.start({ ...attempt, offerSdp });
    assert.isUndefined(starts[0]?.initialItems);
    assert.deepEqual((yield* Queue.takeN(appended, 2)).map(partsOf), [
      turn("Run the tests"),
      turn("Check the types"),
    ]);
  }).pipe(Effect.scoped),
);

// Codex refuses the whole call over 128 items or 8,192 tokens, estimated as UTF-8 bytes / 4.
it.effect.each([
  { history: "many short messages", texts: Array.from({ length: 130 }, (_, i) => `m${i}`) },
  {
    history: "a few long messages",
    texts: Array.from({ length: 12 }, (_, i) => `m${i} ${"🎙️é".repeat(4_000)}`),
  },
])("keeps the newest messages within Codex's start limits: $history", ({ texts }) =>
  Effect.gen(function* () {
    const { service, starts, addMessage } = yield* makeHarness;
    for (const text of texts) yield* addMessage({ role: "user", text });
    yield* service.start({ ...attempt, offerSdp });
    const items = starts[0]?.initialItems ?? [];
    const tokens = items.map(({ text }) => Math.ceil(Buffer.byteLength(text) / 4));
    assert.isAtLeast(items.length, 3);
    assert.isAtMost(items.length, 128);
    assert.isAtMost(
      tokens.reduce((sum, count) => sum + count, 0),
      8_192,
    );
    assert.deepEqual(
      items.map(({ text }) => text.split(" ")[0]),
      texts.slice(-items.length).map((text) => text.split(" ")[0]),
    );
    assert.isTrue(items.every(({ text }) => text.isWellFormed() && !text.includes("\uFFFD")));
  }).pipe(Effect.scoped),
);

it.effect.each([
  { refusal: "an older Codex rejects the field", viaEvent: false },
  { refusal: "Codex accepts the request, then rejects the items", viaEvent: true },
])("starts without the conversation when $refusal", ({ viaEvent }) =>
  Effect.gen(function* () {
    const { service, realtime, emit, appended, type } = yield* makeHarness;
    yield* type("Fix the build");
    const { start } = realtime;
    const requests: Array<boolean> = [];
    realtime.start = (input) => {
      requests.push(input.initialItems !== undefined);
      if (input.initialItems === undefined) return start(input);
      return viaEvent
        ? emit({
            type: "error",
            threadId: input.providerThreadId,
            message: "initial realtime items require realtime v3",
          }).pipe(Effect.asVoid)
        : Effect.fail(codexError("thread/realtime/start.initialItems is not supported"));
    };
    assert.equal((yield* service.start({ ...attempt, offerSdp })).answerSdp, "answer-1");
    assert.deepEqual(requests, [true, false]);
    yield* type("Check the types");
    assert.deepEqual(partsOf(yield* Queue.take(appended)), turn("Check the types"));
  }).pipe(Effect.scoped),
);

it.effect("shares a typed turn with the call once and never echoes voice or handoffs", () =>
  Effect.gen(function* () {
    const { service, emit, type, appended, transcripts, ask } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    yield* emit({
      type: "transcript",
      threadId: nativeThreadId,
      role: "user",
      text: "Run the tests",
      done: true,
    });
    yield* transcripts.pipe(Stream.take(1), Stream.runDrain);
    yield* ask("handoff-1", "Run the tests");
    yield* handoffResult(events);

    // Runs are shared in order, so an echoed handoff would come before this.
    yield* type("Check the types");
    const shared = yield* Queue.take(appended);
    assert.match(shared.text, /^\[Context only/);
    assert.deepEqual(partsOf(shared), turn("Check the types"));
    assert.lengthOf(yield* Queue.clear(appended), 0);
  }).pipe(Effect.scoped),
);

it.effect("a Codex that takes no text loses the typed turn, not the call", () =>
  Effect.gen(function* () {
    const { service, realtime, type } = yield* makeHarness;
    const refused = yield* Deferred.make<void>();
    realtime.appendText = () =>
      Deferred.succeed(refused, undefined).pipe(
        Effect.andThen(Effect.fail(codexError("unknown method thread/realtime/appendText"))),
      );
    yield* service.start({ ...attempt, offerSdp });
    yield* type("Check the types");
    yield* Deferred.await(refused);
    assert.deepEqual(yield* service.stop(attempt), { stopped: true });
  }).pipe(Effect.scoped),
);

it.effect("shares only turns that completed", () =>
  Effect.gen(function* () {
    const { service, type, appended, script } = yield* makeHarness;
    script.endings.set("Break it", "failed").set("Stop it", "interrupted");
    yield* service.start({ ...attempt, offerSdp });
    yield* type("Break it");
    yield* type("Stop it");
    yield* type("Check the types");
    assert.deepEqual(partsOf(yield* Queue.take(appended)), turn("Check the types"));
  }).pipe(Effect.scoped),
);

it.effect("shares a completed turn however many newer ones are queued", () =>
  Effect.gen(function* () {
    const { service, type, appended, holdTurns } = yield* makeHarness;
    yield* service.start({ ...attempt, offerSdp });
    const release = yield* holdTurns;
    yield* type("Run the tests", "running");
    yield* Effect.forEach(Array.from({ length: 21 }), (_, index) =>
      type(`Later ${index}`, "queued"),
    );
    yield* release;
    assert.deepEqual(partsOf(yield* Queue.take(appended)), turn("Run the tests"));
  }).pipe(Effect.scoped),
);

it.effect.each([
  { change: "undid", latest: { status: "rolled_back" } as const, kept: [] },
  { change: "cleared", latest: { freshContext: true }, kept: ["New topic"] },
])("does not share a completed turn the user $change before it was shared", ({ latest, kept }) =>
  Effect.gen(function* () {
    const { service, type, appended, realtime, changeLatestRun } = yield* makeHarness;
    const { start } = realtime;
    // The call follows the thread from before it connects, so it replays both completions.
    realtime.start = (input) =>
      Effect.gen(function* () {
        if (kept.length > 0) yield* type("Old topic");
        yield* type("New topic");
        yield* changeLatestRun(latest);
        yield* start(input);
      }).pipe(Effect.orDie);
    yield* service.start({ ...attempt, offerSdp });
    yield* type("Check the types");
    const prompts = [...kept, "Check the types"];
    assert.deepEqual(
      (yield* Queue.takeN(appended, prompts.length)).map(partsOf),
      prompts.map((prompt) => turn(prompt)),
    );
  }).pipe(Effect.scoped),
);

it.effect("sends nothing more about a turn undone while it is being shared", () =>
  Effect.gen(function* () {
    const { service, type, appended, realtime, changeLatestRun } = yield* makeHarness;
    const appendText = realtime.appendText!;
    let undone = false;
    realtime.appendText = (input) =>
      Effect.gen(function* () {
        yield* appendText(input);
        if (undone) return;
        undone = true;
        yield* changeLatestRun({ status: "rolled_back" });
      }).pipe(Effect.orDie);
    yield* service.start({ ...attempt, offerSdp });
    yield* type("Undo me");
    yield* Queue.take(appended);
    yield* type("Check the types");
    assert.deepEqual(partsOf(yield* Queue.take(appended)), turn("Check the types"));
  }).pipe(Effect.scoped),
);

it.effect("answers with the final answer, never with progress notes", () =>
  Effect.gen(function* () {
    const { service, type, appended, script, ask } = yield* makeHarness;
    const { events } = yield* collect(service);
    const notes = [{ text: "Looking at the logs.", phase: "commentary" }] as const;
    const answered = [
      ...notes,
      { text: "The build passes.", phase: "final_answer" },
      { text: "Cleaning up.", phase: "commentary" },
    ] as const;
    script.replies
      .set("Fix the build", answered)
      .set("Ship it", answered)
      .set("Look around", notes)
      .set("Look again", notes);
    yield* service.start({ ...attempt, offerSdp });
    yield* ask("handoff-1", "Ship it");
    assert.equal(yield* handoffResult(events), "The build passes.");
    yield* ask("handoff-2", "Look around");
    assert.equal(yield* handoffResult(events), "T3 finished without a summary.");
    yield* type("Fix the build");
    yield* type("Look again");
    assert.deepEqual((yield* Queue.takeN(appended, 2)).map(partsOf), [
      turn("Fix the build", "The build passes."),
      ["Request: Look again"],
    ]);
  }).pipe(Effect.scoped),
);

// A steer the running turn does not take becomes a turn of its own or is lost. Either way, the
// typed turn's answer is not its answer.
it.effect.each([
  { turn: "reads", answer: "The tests pass.", typedAnswer: false },
  { turn: "reads late", answer: "The tests pass.", typedAnswer: false },
  { turn: "declines", answer: "Lint is clean.", typedAnswer: true },
  { turn: "declines late", answer: "Lint is clean.", typedAnswer: true },
  { turn: "never reads", answer: "Lint is clean.", typedAnswer: true },
  { turn: "drops", answer: "T3 did not get to that request", typedAnswer: true },
  // A retry finds the turn over and sends the request as its own.
  { turn: "refuses", answer: "Lint is clean.", typedAnswer: true },
] as const)("a voice request keeps its own answer when a typed turn $turn it", (scenario) =>
  Effect.gen(function* () {
    const { service, type, holdTurns, appended, script, steered, ask, awaitTurnEnd, answerSteer } =
      yield* makeHarness;
    script.steer = scenario.turn;
    script.replies
      .set("And lint", [{ text: "Lint is clean." }])
      .set("Check the types", [{ text: "The types check." }]);
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    const release = yield* holdTurns;
    yield* type("Run the tests", "running");
    yield* ask("handoff-1", "And lint");
    yield* Queue.take(steered);
    yield* release;
    if (scenario.turn.endsWith("late")) {
      yield* awaitTurnEnd;
      // Nothing is shared while it could still turn out to be the voice request's answer.
      const early = yield* asTimePasses(
        "100 millis",
        Queue.take(appended).pipe(Effect.timeoutOption("10 seconds")),
      );
      assert.isTrue(Option.isNone(early));
      yield* answerSteer;
    }
    assert.include(yield* asTimePasses("100 millis", handoffResult(events)), scenario.answer);
    yield* type("Check the types");
    assert.deepEqual((yield* Queue.takeN(appended, 2)).map(partsOf), [
      scenario.typedAnswer ? turn("Run the tests") : ["Request: Run the tests"],
      turn("Check the types", "The types check."),
    ]);
  }).pipe(Effect.scoped),
);

it.effect.each(["drops", "refuses"] as const)(
  "a voice request that a running turn %s is reported while that turn still runs",
  (steer) =>
    Effect.gen(function* () {
      const { service, type, holdTurns, appended, script, ask } = yield* makeHarness;
      script.steer = steer;
      const { events } = yield* collect(service);
      yield* service.start({ ...attempt, offerSdp });
      const release = yield* holdTurns;
      yield* type("Run the tests", "running");
      yield* ask("handoff-1", "And lint");
      assert.include(
        yield* asTimePasses("100 millis", handoffResult(events)),
        "T3 did not get to that request",
      );
      yield* release;
      assert.deepEqual(partsOf(yield* Queue.take(appended)), turn("Run the tests"));
    }).pipe(Effect.scoped),
);

it.effect("a voice request declined after Stop is not answered by the stopped turn", () =>
  Effect.gen(function* () {
    const {
      service,
      type,
      holdTurns,
      script,
      steered,
      ask,
      stopRunning,
      awaitTurnEnd,
      answerSteer,
    } = yield* makeHarness;
    script.steer = "declines late";
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    // Stop ends this turn, so nothing releases it.
    yield* holdTurns.pipe(Effect.asVoid);
    yield* type("Run the tests", "running");
    yield* ask("handoff-1", "And lint");
    yield* Queue.take(steered);
    yield* stopRunning;
    yield* awaitTurnEnd;
    yield* answerSteer;
    assert.include(yield* handoffResult(events), "T3 did not get to that request");
  }).pipe(Effect.scoped),
);

it.effect("a steer confirmed long after its turn was shared does not repeat the answer", () =>
  Effect.gen(function* () {
    const { service, type, holdTurns, appended, script, steered, ask, answerSteer } =
      yield* makeHarness;
    script.steer = "reads late";
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    const release = yield* holdTurns;
    yield* type("Run the tests", "running");
    yield* ask("handoff-1", "And lint");
    yield* Queue.take(steered);
    yield* release;
    // The stuck steer holds the typed turn back only for a while.
    const shared = yield* asTimePasses(
      "1 second",
      Queue.take(appended).pipe(Effect.timeoutOption("2 minutes")),
    );
    assert.deepEqual(Option.map(shared, partsOf), Option.some(turn("Run the tests")));
    yield* answerSteer;
    assert.include(yield* handoffResult(events), "already in this conversation");
  }).pipe(Effect.scoped),
);

it.effect.each([
  { codex: "takes", result: "already in this conversation" },
  { codex: "refuses", result: "The tests pass." },
  { codex: "never confirms", result: "The tests pass." },
])("a handoff waits to see whether Codex $codex the shared answer", ({ codex, result }) =>
  Effect.gen(function* () {
    const { service, type, holdTurns, realtime, script, steered, ask, answerSteer } =
      yield* makeHarness;
    script.steer = "reads late";
    const sharing = yield* Deferred.make<void>();
    const taken = yield* Deferred.make<void, ProviderAdapter.ProviderAdapterProtocolError>();
    realtime.appendText = () =>
      Deferred.succeed(sharing, undefined).pipe(Effect.andThen(Deferred.await(taken)));
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    const release = yield* holdTurns;
    yield* type("Run the tests", "running");
    yield* ask("handoff-1", "And lint");
    yield* Queue.take(steered);
    yield* release;
    yield* asTimePasses("1 second", Deferred.await(sharing));
    yield* answerSteer;
    // A whole turn runs meanwhile, so the handoff has had every chance to answer too early.
    yield* type("Check the types");
    assert.isFalse(
      (yield* Queue.clear(events)).some((event) => event.type === "handoff" && event.done),
    );
    if (codex === "takes") yield* Deferred.succeed(taken, undefined);
    if (codex === "refuses") yield* Deferred.fail(taken, codexError("unknown method"));
    assert.include(yield* asTimePasses("1 second", handoffResult(events)), result);
  }).pipe(Effect.scoped),
);

it.effect("starts Codex without a typed steer the turn refused", () =>
  Effect.gen(function* () {
    const { service, starts, type, steer, holdTurns, script, orchestrator, awaitTurnEnd } =
      yield* makeHarness;
    script.steer = "refuses";
    const release = yield* holdTurns;
    yield* type("Run the tests", "running");
    yield* steer("And lint");
    yield* asTimePasses("100 millis", orchestrator.awaitActiveSteerDelivery(threadId));
    yield* release;
    yield* awaitTurnEnd;
    yield* service.start({ ...attempt, offerSdp });
    assert.deepEqual(starts[0]?.initialItems, [
      { role: "user", text: "Run the tests" },
      { role: "assistant", text: "The tests pass." },
    ]);
  }).pipe(Effect.scoped),
);

it.effect("starts Codex without a steer a disabled provider lost, even once that is pruned", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    const { service, starts, type, steer, holdTurns, script, steered, effectOutbox, sql } = harness;
    const steerCommand = CommandId.make("steer:And lint");
    script.steer = "declines late";
    const release = yield* holdTurns;
    yield* type("Run the tests", "running");
    yield* steer("And lint");
    yield* Queue.take(steered);
    yield* harness.setProviderEnabled("codex", false);
    yield* release;
    yield* harness.awaitTurnEnd;
    yield* harness.answerSteer;
    // Also waits for the checkpoint of the turn, the last thing it owes.
    const { runs } = yield* harness.orchestrator.getThreadProjection(threadId);
    yield* harness.orchestrator.awaitActiveSteerDelivery(threadId, {
      messageId: MessageId.make("steer:And lint"),
      runId: runs[0]!.id,
    });
    assert.deepEqual(
      (yield* effectOutbox.listByCommandId(steerCommand)).map(({ status }) => status),
      ["cancelled"],
    );
    // Nothing the thread still owes would hold up removing its worktree.
    assert.deepEqual(yield* EffectOutbox.unfinishedDeletionEffects(sql, threadId), []);

    const longAgo = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { days: 8 }));
    yield* sql`UPDATE orchestration_v2_effect_outbox SET completed_at = ${longAgo}`;
    yield* effectOutbox.pruneSettled;
    assert.deepEqual(yield* effectOutbox.listByCommandId(steerCommand), []);
    const { turnItems } = yield* harness.orchestrator.getThreadProjection(threadId);
    const deliveries = yield* harness.orchestrator.getSteerDeliveries(threadId, turnItems);
    assert.deepEqual(Array.from(deliveries.values()), ["undelivered"]);

    yield* harness.setProviderEnabled("codex", true);
    yield* service.start({ ...attempt, offerSdp });
    assert.deepEqual(starts[0]?.initialItems, [
      { role: "user", text: "Run the tests" },
      { role: "assistant", text: "The tests pass." },
    ]);
  }).pipe(Effect.scoped),
);

it.effect.each([
  { row: "fails twice", until: 2, failed: 2, status: "failed" },
  { row: "keeps failing", until: Infinity, failed: 4, status: "completed" },
] as const)(
  "a disabled provider is not asked again when saving its lost steer $row",
  ({ until, failed, status }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      const { type, steer, holdTurns, script, steered, effectOutbox, orchestrator } = harness;
      const steerCommand = CommandId.make("steer:And lint");
      script.steer = "declines late";
      const release = yield* holdTurns;
      yield* type("Run the tests", "running");
      yield* steer("And lint");
      yield* Queue.take(steered);
      yield* harness.setProviderEnabled("codex", false);
      yield* release;
      yield* harness.awaitTurnEnd;
      script.steerReads.until = until;
      yield* harness.answerSteer;
      const [effect] = yield* effectOutbox.listByCommandId(steerCommand);
      yield* asTimePasses("100 millis", effectOutbox.awaitSettled(effect!.id));

      // A failed effect would keep the thread's worktree from ever being cleaned up.
      assert.deepEqual(
        (yield* effectOutbox.listByCommandId(steerCommand)).map((settled) => ({
          status: settled.status,
          attemptCount: settled.attemptCount,
        })),
        [{ status: "cancelled", attemptCount: 1 }],
      );
      assert.equal(yield* Queue.size(steered), 0);
      assert.equal(script.steerReads.failed, failed);
      const { turnItems } = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        turnItems.flatMap((item) =>
          item.type === "user_message" && item.inputIntent === "steer" ? [item.status] : [],
        ),
        [status],
      );
    }).pipe(Effect.scoped),
);

it.effect("a prompt that leaves its turn while the call starts is shared once it has run", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    const { service, starts, type, steer, holdTurns, script, steered, appended, eventSink } =
      harness;
    script.steer = "declines late";
    script.replies.set("And lint", [{ text: "Lint is clean." }]);
    const release = yield* holdTurns;
    yield* type("Run the tests", "running");
    yield* steer("And lint");
    yield* Queue.take(steered);
    yield* release;
    yield* harness.awaitTurnEnd;
    script.afterHistoryRead = Effect.gen(function* () {
      yield* harness.answerSteer;
      yield* eventSink.stream({ threadId, eventType: "run.created" }).pipe(
        Stream.filter(({ event }) => event.type === "run.created" && event.payload.ordinal === 2),
        Stream.runHead,
      );
    }).pipe(Effect.orDie);
    yield* service.start({ ...attempt, offerSdp });
    assert.deepEqual(starts[0]?.initialItems, [
      { role: "user", text: "Run the tests" },
      { role: "assistant", text: "The tests pass." },
    ]);
    assert.deepEqual(partsOf(yield* Queue.take(appended)), turn("And lint", "Lint is clean."));
  }).pipe(Effect.scoped),
);

it.effect("shares a prompt that one turn declined and a restarted turn then ran", () =>
  Effect.gen(function* () {
    const { service, type, steer, holdTurns, script, appended, restartWithQueued } =
      yield* makeHarness;
    script.steer = "declines";
    script.replies.set("And lint", [{ text: "Lint is clean." }]);
    yield* service.start({ ...attempt, offerSdp });
    const release = yield* holdTurns;
    yield* type("Run the tests", "running");
    yield* steer("And lint");
    yield* restartWithQueued("claude");
    yield* release;
    assert.deepEqual(partsOf(yield* Queue.take(appended)), [
      "Request: Run the tests",
      "Request: And lint",
      "Answer: Lint is clean.",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("a voice request lost to a disabled provider is not answered by the typed turn", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    const { service, type, holdTurns, appended, script, steered, ask, awaitTurnEnd } = harness;
    script.steer = "declines late";
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    const release = yield* holdTurns;
    yield* type("Run the tests", "running");
    yield* ask("handoff-1", "And lint");
    yield* Queue.take(steered);
    yield* harness.setProviderEnabled("codex", false);
    yield* release;
    yield* awaitTurnEnd;
    yield* harness.answerSteer;
    assert.include(
      yield* asTimePasses("100 millis", handoffResult(events)),
      "T3 did not get to that request",
    );
    assert.deepEqual(partsOf(yield* Queue.take(appended)), turn("Run the tests"));
    // It ends at once, because a disabled provider cannot take a retry either. A failed effect
    // would keep the thread's worktree from ever being cleaned up.
    const effects = yield* harness.effectOutbox.listByCommandId(
      CommandId.make(liveVoiceHandoffMessageId(threadId, "handoff-1")),
    );
    assert.deepEqual(
      effects.map(({ status, attemptCount }) => ({ status, attemptCount })),
      [{ status: "cancelled", attemptCount: 1 }],
    );
    assert.include(effects[0]?.lastError, "ProviderInstanceDisabled");
  }).pipe(Effect.scoped),
);

it.effect.each(["stopped", "replaced"] as const)(
  "sends Codex nothing more once the call is being %s",
  (ending) =>
    Effect.gen(function* () {
      const { service, realtime, type, appended, finishSubagent } = yield* makeHarness;
      const sharing = yield* Deferred.make<void>();
      const closing = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const stopping = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      // One follower is slow to let go of its request while the other is still listening.
      realtime.appendText = () =>
        Deferred.succeed(sharing, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(closed))),
          ),
        );
      realtime.stop = () =>
        Deferred.succeed(stopping, undefined).pipe(Effect.andThen(Deferred.await(stopped)));
      yield* service.start({ ...attempt, offerSdp });
      yield* type("Run the tests");
      yield* Deferred.await(sharing);
      const ended = yield* (
        ending === "stopped"
          ? service.stop(attempt).pipe(Effect.asVoid)
          : service.start({ ...secondAttempt, offerSdp }).pipe(Effect.asVoid)
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(closing);
      yield* finishSubagent("while-closing");
      yield* type("Check the types");
      yield* Deferred.succeed(closed, undefined);
      yield* Deferred.await(stopping);
      yield* finishSubagent("while-stopping");
      yield* type("Format the code");
      yield* Deferred.succeed(stopped, undefined);
      yield* Fiber.join(ended);
      assert.lengthOf(yield* Queue.clear(appended), 0);
    }).pipe(Effect.scoped),
);

it.effect.each([
  { codex: "speaks it", delivered: true, spoken: true },
  { codex: "rejects it", delivered: false, spoken: false },
  { codex: "has no way to speak it", delivered: false, spoken: false },
  // Codex may have spoken these two, so a client that sends them again could repeat them.
  { codex: "never answers", delivered: true, spoken: false },
  { codex: "is lost before it answers", delivered: true, spoken: false },
])("reports a finished subagent once as a check-in when Codex $codex", (scenario) =>
  Effect.gen(function* () {
    const { service, finishSubagent, realtime, appended } = yield* makeHarness;
    const asked = yield* Deferred.make<void>();
    const answer = {
      "rejects it": Effect.fail(codexError("unknown method thread/realtime/appendSpeech")),
      "never answers": Effect.never,
      "is lost before it answers": Effect.fail(
        new ProviderAdapter.ProviderAdapterProtocolError({
          driver: ProviderDriverKind.make("codex"),
          detail: "The app-server exited",
          reason: "outcome_unknown",
        }),
      ),
    }[scenario.codex];
    if (answer !== undefined) {
      realtime.appendSpeech = () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(answer));
    } else if (!scenario.spoken) delete realtime.appendSpeech;
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    yield* finishSubagent("check-in-1");
    yield* finishSubagent("check-in-2");
    if (scenario.codex === "never answers") {
      yield* Deferred.await(asked);
      yield* TestClock.adjust("10 seconds");
    }
    const checkIn = (yield* takeUntil(events, (event) => event.type === "handoff")).at(-1);
    // A client sends the check-in itself unless the server says it already did.
    assert.equal(
      checkIn?.type === "handoff" && checkIn.deliveredByServer === true,
      scenario.delivered,
    );
    assert.deepEqual(
      (yield* Queue.clear(appended)).map(({ lane, text }) => [lane, text]),
      scenario.spoken ? [["speech", "Reviewer completed: Looks good."]] : [],
    );
    assert.deepInclude(checkIn, {
      kind: "checkin",
      handoffId: "subagent:subagent-1",
      text: "Reviewer completed: Looks good.",
      done: true,
    });
    const reconnected = yield* collect(service);
    assert.lengthOf(
      reconnected.snapshot.type === "snapshot"
        ? (reconnected.snapshot.calls[0]?.handoffs ?? [])
        : [],
      1,
    );
  }).pipe(Effect.scoped),
);
