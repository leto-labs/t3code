import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  type LiveVoiceEvent,
  type LiveVoiceHandoffConfig,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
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
  const emit = (event: ProviderAdapter.ProviderAdapterRealtimeEvent) =>
    PubSub.publish(realtimeEvents, event);
  const realtime: ProviderAdapter.ProviderAdapterRealtime = {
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
                startTurn: Effect.fn("LiveVoiceTest.startTurn")(function* (turn) {
                  sent.push(turn);
                  const at = yield* DateTime.now;
                  const providerTurnId = ProviderTurnId.make(`turn:${turn.attemptId}`);
                  yield* Queue.offerAll(providerEvents, [
                    {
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
                    },
                    {
                      type: "message.updated",
                      driver: runtime.driver,
                      message: {
                        id: MessageId.make(`answer:${turn.runId}`),
                        threadId,
                        runId: turn.runId,
                        nodeId: turn.rootNodeId,
                        role: "assistant",
                        text: "The tests pass.",
                        attachments: [],
                        streaming: false,
                        createdBy: "agent",
                        creationSource: "provider",
                        createdAt: at,
                        updatedAt: at,
                      },
                    },
                    {
                      type: "turn.terminal",
                      driver: runtime.driver,
                      providerThreadId: turn.providerThread.id,
                      providerTurnId,
                      runOrdinal: turn.runOrdinal,
                      status: "completed",
                      failure: null,
                      threadDisposition: "reusable",
                    },
                  ]);
                }),
              } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
            }),
          ),
        ),
    } satisfies ProviderAdapter.ProviderAdapter["Service"];
  });
  const runtime = yield* Layer.build(
    LiveVoiceService.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provideMerge(
        ProviderReplayHarness.layerWithRegistry(
          { name: "live-voice" },
          ProviderAdapterRegistry.layerFromAdapters(adapters),
          {
            settings: {
              providerInstances: Object.fromEntries(
                adapters.map(({ instanceId, driver }) => [instanceId, { driver, enabled: true }]),
              ),
            },
          },
        ),
      ),
      Layer.provide(NodeCrypto.layer),
    ),
  );
  const orchestrator = Context.get(runtime, Orchestrator.OrchestratorV2);
  const eventSink = Context.get(runtime, EventSink.EventSinkV2);
  const sessions = Context.get(runtime, ProviderSessionManager.ProviderSessionManagerV2);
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
  return {
    service: Context.get(runtime, LiveVoiceService.LiveVoiceService),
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

it.effect("reports a finished subagent to the call once as a check-in", () =>
  Effect.gen(function* () {
    const { service, eventSink } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    const now = yield* DateTime.now;
    const finished = {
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
    } as const;
    yield* eventSink.write({ events: [{ ...finished, id: EventId.make("check-in-1") }] });
    yield* eventSink.write({ events: [{ ...finished, id: EventId.make("check-in-2") }] });
    const checkIn = (yield* takeUntil(events, (event) => event.type === "handoff")).at(-1);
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
