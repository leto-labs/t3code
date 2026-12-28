import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderTurnId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { StreamingVoiceCommand } from "@t3tools/contracts/streamingVoice";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Quiescence from "@t3tools/shared/Quiescence";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Calls from "../../../testkit/story/Calls.ts";
import * as StubAdapter from "../../../testkit/story/StubAdapter.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "../../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  StreamingSpeechConnectionError,
  type StreamingSpeechError,
} from "./StreamingSpeechError.ts";
import { StreamingStt, type StreamingSttEvent } from "./StreamingStt.ts";
import { StreamingTts, type StreamingTtsEvent } from "./StreamingTts.ts";
import * as StreamingVoiceService from "./StreamingVoiceService.ts";

const threadId = ThreadId.make("thread-streaming-voice");
const otherThreadId = ThreadId.make("thread-beside-it");
const attemptId = "92df7d1b-606b-4495-8cee-01a98ed8bee5";
const otherAttemptId = "c2469531-645e-47b6-9e83-259d65a2dde4";
const selection = (instanceId: string) => ({
  instanceId: ProviderInstanceId.make(instanceId),
  model: `${instanceId}-model`,
});
const start = {
  type: "start",
  threadId,
  attemptId,
  runConfig: {
    modelSelection: selection("codex"),
    runtimeMode: "approval-required",
    interactionMode: "default",
  },
} satisfies StreamingVoiceCommand;

const lost = new StreamingSpeechConnectionError({ provider: "elevenlabs", stage: "stream" });
const setRuntimeMode = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  runtimeMode: RuntimeMode,
) =>
  orchestrator.dispatch({
    type: "thread.runtime-mode.set",
    commandId: CommandId.make(`user-sets-${runtimeMode}`),
    threadId,
    runtimeMode,
  });

type SpeechEvents<Event> = Queue.Queue<Event, StreamingSpeechError | Cause.Done>;

/** Speech whose audio is the text itself, so that a test reads what the user hears. */
const makeSpeech = Effect.gen(function* () {
  const hearing = yield* Queue.unbounded<{
    readonly events: SpeechEvents<StreamingSttEvent>;
    readonly audio: Queue.Queue<Uint8Array>;
    readonly closed: Deferred.Deferred<void>;
  }>();
  const voices = yield* Queue.unbounded<{
    readonly events: SpeechEvents<StreamingTtsEvent>;
    readonly closed: Deferred.Deferred<void>;
  }>();
  /** Holds back audio, as a provider that is still working on it. */
  const script = {
    audio: Effect.void as Effect.Effect<unknown>,
    refuseHearing: false,
    /** Holds back the connection that hears the user. */
    connect: Effect.void as Effect.Effect<unknown>,
    /** Runs before the provider answers a steer. */
    steer: Effect.void as Effect.Effect<unknown>,
    /** Runs before the engine sets a mode in the thread. */
    setMode: Effect.void as Effect.Effect<unknown>,
    /** Runs before a request reaches the thread. */
    send: Effect.void as Effect.Effect<unknown>,
  };
  const layerStt = Layer.succeed(StreamingStt, {
    connect: Effect.fn("StreamingVoiceTest.stt")(function* () {
      yield* script.connect;
      if (script.refuseHearing) return yield* lost;
      const events = yield* Queue.unbounded<StreamingSttEvent, StreamingSpeechError | Cause.Done>();
      const audio = yield* Queue.unbounded<Uint8Array>();
      const closed = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
      yield* Queue.offer(hearing, { events, audio, closed });
      return {
        events: Stream.fromQueue(events),
        send: (pcm: Uint8Array) => Queue.offer(audio, pcm).pipe(Effect.asVoid),
      };
    }),
  });
  const layerTts = Layer.succeed(StreamingTts, {
    connect: Effect.fn("StreamingVoiceTest.tts")(function* () {
      const events = yield* Queue.bounded<StreamingTtsEvent, StreamingSpeechError | Cause.Done>(4);
      const closed = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
      yield* Queue.offer(voices, { events, closed });
      let replies = 0;
      return {
        events: Stream.fromQueue(events),
        startReply: Effect.sync(() => {
          const contextId = `context-${(replies += 1)}`;
          let written = "";
          return {
            contextId,
            write: (text: string) =>
              Effect.sync(() => {
                written += text;
              }),
            flush: Effect.suspend(() => {
              const pcm = new TextEncoder().encode(written.trim().padEnd(2));
              written = "";
              return script.audio.pipe(
                Effect.andThen(Queue.offer(events, { type: "audio", contextId, pcm, words: [] })),
                Effect.asVoid,
              );
            }),
            finish: Queue.offer(events, { type: "finished", contextId, words: [] }).pipe(
              Effect.asVoid,
            ),
            cancel: Effect.void,
          };
        }),
      };
    }),
  });
  return { hearing, voices, script, layer: Layer.merge(layerStt, layerTts) };
});

/** A turn of the thread's model, which writes what the test tells it to. */
interface ModelTurn {
  readonly input: ProviderAdapter.ProviderAdapterTurnInput;
  /** Emits the text of a message so far, as providers do. */
  readonly write: (
    id: string,
    text: string,
    options?: {
      readonly done?: true;
      readonly item?: Partial<Extract<OrchestrationV2TurnItem, { type: "assistant_message" }>>;
      readonly type?: "reasoning";
    },
  ) => Effect.Effect<void>;
  readonly emit: (event: ProviderAdapter.ProviderAdapterEvent) => Effect.Effect<void>;
  /** "dropped" is a failure before the model took the prompt, which T3 may retry. */
  readonly end: (status: "completed" | "interrupted" | "failed" | "dropped") => Effect.Effect<void>;
}

type WriteOptions = NonNullable<Parameters<ModelTurn["write"]>[2]>;

const makeHarness = Effect.gen(function* () {
  const speech = yield* makeSpeech;
  const turns = yield* Queue.unbounded<ModelTurn>();
  const steers = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterSteerInput>();
  const interrupts = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterInterruptInput>();
  /** What the engine holds of the provider sessions. */
  const held = { subscriptions: 0, sessions: 0 };
  const calls = Calls.make(Quiescence.makeController().tracker);
  const adapters = ["codex", "claude"].map((key) => {
    const adapter = StubAdapter.make({
      key,
      config: {
        driver: key === "claude" ? "claudeAgent" : "codex",
        // Claude takes a message sent during a turn only after it here.
        ...(key === "claude" ? { capabilities: { turns: { supportsActiveSteering: false } } } : {}),
      },
      calls,
      turns: new Map(),
    });
    return {
      ...adapter,
      openSession: Effect.fn("StreamingVoiceTest.openSession")(function* (session) {
        const runtime = yield* adapter.openSession(session);
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const { driver } = runtime;
        return {
          ...runtime,
          events: Stream.fromQueue(events),
          applyThreadTitle: () => Effect.void,
          unloadThread: () => Effect.void,
          interruptTurn: (interrupt) => Queue.offer(interrupts, interrupt).pipe(Effect.asVoid),
          steerTurn: (steer) =>
            Queue.offer(steers, steer).pipe(Effect.andThen(speech.script.steer), Effect.asVoid),
          startTurn: Effect.fn("StreamingVoiceTest.startTurn")(function* (input) {
            const startedAt = yield* DateTime.now;
            const providerTurnId = ProviderTurnId.make(`turn:${input.attemptId}`);
            const scope = {
              threadId: input.threadId,
              runId: input.runId,
              nodeId: input.rootNodeId,
            };
            const emit = (event: ProviderAdapter.ProviderAdapterEvent) =>
              Queue.offer(events, event).pipe(Effect.asVoid);
            yield* emit({
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: providerTurnId,
                providerThreadId: input.providerThread.id,
                nodeId: input.rootNodeId,
                runAttemptId: input.attemptId,
                nativeTurnRef: null,
                ordinal: input.providerTurnOrdinal,
                status: "running",
                startedAt,
                completedAt: null,
              },
            });
            let written = 0;
            const ordinals = new Map<string, number>();
            const terminal = {
              type: "turn.terminal",
              driver,
              providerThreadId: input.providerThread.id,
              providerTurnId,
              runOrdinal: input.runOrdinal,
              threadDisposition: "reusable",
            } as const;
            yield* Queue.offer(turns, {
              input,
              emit,
              write: Effect.fnUntraced(function* (
                id: string,
                text: string,
                { done, item, type }: WriteOptions = {},
              ) {
                const at = yield* DateTime.now;
                const messageId = MessageId.make(`${input.runId}:${id}`);
                const ordinal = ordinals.get(id) ?? input.runOrdinal * 100 + (written += 1);
                ordinals.set(id, ordinal);
                const shared = {
                  ...scope,
                  id: TurnItemId.make(`item:${messageId}`),
                  providerThreadId: input.providerThread.id,
                  providerTurnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal,
                  status: done ? "completed" : "running",
                  title: null,
                  text,
                  streaming: done !== true,
                  startedAt: at,
                  completedAt: done ? at : null,
                  updatedAt: at,
                } as const;
                if (type === "reasoning")
                  return yield* emit({
                    type: "turn_item.updated",
                    driver,
                    turnItem: { ...shared, type },
                  });
                const turnItem = {
                  ...shared,
                  type: "assistant_message" as const,
                  messageId,
                  ...item,
                };
                yield* emit({
                  type: "message.updated",
                  driver,
                  message: {
                    ...scope,
                    threadId: turnItem.threadId,
                    runId: turnItem.runId,
                    id: messageId,
                    role: "assistant",
                    text,
                    attachments: [],
                    streaming: done !== true,
                    createdBy: "agent",
                    creationSource: "provider",
                    createdAt: at,
                    updatedAt: at,
                  },
                });
                yield* emit({ type: "turn_item.updated", driver, turnItem });
              }),
              end: (status) =>
                emit(
                  status === "completed" || status === "interrupted"
                    ? { ...terminal, status, failure: null }
                    : {
                        ...terminal,
                        status: "failed",
                        ...(status === "dropped" ? { promptDropped: true } : {}),
                        failureItemOrdinal: input.runOrdinal * 100 + 99,
                        failure: {
                          class: status === "dropped" ? "transport_error" : "provider_error",
                          message: '{"code":"token_quota_exceeded"}',
                          code: null,
                          retryable: false,
                        },
                      },
                ),
            });
          }),
        } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
      }),
    } satisfies ProviderAdapter.ProviderAdapter["Service"];
  });
  const layerServerSettings = ServerSettings.layerTest({
    promptSuggestionsEnabled: false,
    continueThreadsAfterServerUpdate: true,
    // The default, which stores streamed text only once its paragraph ends.
    responseStreamingMode: "paragraph",
    providerInstances: Object.fromEntries(
      adapters.map(({ driver, instanceId }) => [instanceId, { driver, enabled: true }]),
    ),
  }).pipe(Layer.orDie);
  const runtime = yield* Layer.build(
    ProviderReplayHarness.layerWithRegistry(
      { name: "streaming-voice" },
      ProviderAdapterRegistry.layerFromAdapters(adapters),
      { layerServerSettings },
    ).pipe(Layer.provideMerge(layerServerSettings), Layer.provideMerge(NodeCrypto.layer)),
  );
  const orchestrator = Context.get(runtime, Orchestrator.OrchestratorV2);
  const sessions = Context.get(runtime, ProviderSessionManager.ProviderSessionManagerV2);
  const threads = Context.get(runtime, ThreadManagementService.ThreadManagementService);
  const watched = new WeakMap<object, ProviderAdapter.ProviderAdapterSessionRuntime>();
  const count = (kind: keyof typeof held, by: number) =>
    Effect.sync(() => {
      held[kind] += by;
    });
  /** The engine as a server start makes it, which knows nothing of earlier calls. */
  const startServer = Layer.build(
    StreamingVoiceService.layer.pipe(
      Layer.provide(speech.layer),
      Layer.provide(
        Layer.succeed(ThreadManagementService.ThreadManagementService, {
          ...threads,
          dispatch: (command) =>
            Effect.suspend(() =>
              command.type === "thread.runtime-mode.set" ? speech.script.setMode : Effect.void,
            ).pipe(Effect.andThen(threads.dispatch(command))),
          sendToThread: (input) =>
            Effect.suspend(() => speech.script.send).pipe(
              Effect.andThen(threads.sendToThread(input)),
            ),
        }),
      ),
      Layer.provide(
        Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, {
          ...sessions,
          keepAlive: (input) =>
            Effect.acquireRelease(count("sessions", 1), () => count("sessions", -1)).pipe(
              Effect.andThen(sessions.keepAlive(input)),
            ),
          get: (id, options) =>
            sessions.get(id, options).pipe(
              Effect.map(
                Option.map((session) => {
                  const { subscribeEvents } = session;
                  const known = watched.get(session);
                  if (known !== undefined || subscribeEvents === undefined) return known ?? session;
                  const counted = {
                    ...session,
                    subscribeEvents: (accept?: Parameters<typeof subscribeEvents>[0]) =>
                      Effect.map(
                        Effect.tap(subscribeEvents(accept), () => count("subscriptions", 1)),
                        ({ close, events }) => ({
                          events,
                          close: Effect.andThen(count("subscriptions", -1), close),
                        }),
                      ),
                  };
                  watched.set(session, counted);
                  return counted;
                }),
              ),
            ),
        }),
      ),
    ),
  ).pipe(
    Effect.provide(runtime),
    Effect.map((built) => Context.get(built, StreamingVoiceService.StreamingVoiceService)),
  );
  let service = yield* startServer;
  for (const id of [threadId, otherThreadId])
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${id}`),
      threadId: id,
      projectId: ProjectId.make("project-voice"),
      title: "Voice call",
      modelSelection: selection("codex"),
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });

  /** Opens a call and shows what its client gets, one line per frame. */
  const open = Effect.fnUntraced(function* (
    command: Extract<StreamingVoiceCommand, { type: "start" }> = start,
  ) {
    const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
      Scope.close(scope, Exit.void),
    );
    const call = yield* service.open(command).pipe(Scope.provide(scope));
    const short = (replyId: string) => replyId.replace(`${call.callId}:reply:`, "");
    const got = yield* Queue.unbounded<string>();
    const rows: Array<readonly [text: string, messageId: MessageId | undefined]> = [];
    const receive = yield* call.frames.pipe(
      Stream.tap((frame) =>
        Effect.sync(() => {
          if (frame instanceof Uint8Array) return;
          if (frame.type === "reply-text") rows.push([frame.delta.trim(), frame.messageId]);
          if (frame.type === "transcript-final") rows.push([frame.text, frame.messageId]);
        }),
      ),
      Stream.runForEach((frame) =>
        Queue.offer(
          got,
          frame instanceof Uint8Array
            ? `audio ${new TextDecoder().decode(frame)}`
            : "replyId" in frame
              ? `${frame.type} ${short(frame.replyId)}${"delta" in frame ? ` ${frame.delta.trim()}` : ""}`
              : frame.type === "ready"
                ? "ready"
                : [
                    frame.type,
                    ...Object.entries(frame).flatMap(([key, value]) =>
                      key === "type" || key === "messageId" ? [] : [value],
                    ),
                  ].join(" "),
        ),
      ),
      Effect.forkIn(scope),
    );
    const until = (line: string) =>
      Stream.fromQueue(got).pipe(
        Stream.takeUntil((other) => other === line),
        Stream.runCollect,
      );
    return {
      call,
      rows,
      scope,
      until,
      ended: Fiber.join(receive),
      interrupt: (reply: number) =>
        call.handle({
          type: "interrupt",
          replyId: `${call.callId}:reply:${reply}`,
          playedMs: 100,
        }),
      played: (reply: number) =>
        call.handle({ type: "playback-finished", replyId: `${call.callId}:reply:${reply}` }),
    };
  });
  const hears = (
    { events }: { readonly events: SpeechEvents<StreamingSttEvent> },
    text: string,
    type: StreamingSttEvent["type"] = "committed",
  ) => Queue.offer(events, { type, text });
  /** Until the checkpoint after it is captured, the thread counts as busy. */
  const awaitRunEnd = ({ input }: Pick<ModelTurn, "input">) =>
    orchestrator.streamStoredEventsFrom({ threadId, eventType: "run.updated" }).pipe(
      Stream.takeUntil(
        ({ event }) =>
          event.type === "run.updated" &&
          event.payload.id === input.runId &&
          event.payload.completedAt !== null,
      ),
      Stream.runDrain,
      Effect.andThen(Context.get(runtime, EffectWorker.OrchestrationEffectWorkerV2).drain()),
    );
  return {
    ...speech,
    awaitRunEnd,
    service,
    restartServer: Context.get(
      runtime,
      ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService,
    )
      .reconcile("startup")
      .pipe(
        Effect.andThen(startServer),
        Effect.map((next) => {
          service = next;
        }),
      ),
    orchestrator,
    sessions,
    held,
    turns,
    steers,
    interrupts,
    open,
    hears,
  };
});

it.effect("speaks a reply before its first paragraph is stored", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, orchestrator, turns } = yield* makeHarness;
    const client = yield* open();
    expect(yield* client.until("ready")).toEqual(["ready"]);
    const ear = yield* Queue.take(hearing);
    yield* client.call.hear(new Uint8Array([1, 2]));
    expect(yield* Queue.take(ear.audio)).toEqual(new Uint8Array([1, 2]));

    yield* hears(ear, "What changed?");
    const turn = yield* Queue.take(turns);
    expect(turn.input.modelSelection.model).toBe("codex-model");
    expect(turn.input.message.text).toContain("What changed?");
    expect(turn.input.message.text).toContain("hears each sentence as you write it");

    yield* turn.write("thought", "The user wants a summary. ", { type: "reasoning" });
    yield* turn.write("child", "I am a subagent. ", {
      item: { threadId: ThreadId.make("thread-child"), runId: null },
    });
    yield* turn.write("note", "Looking at the log. ", { item: { phase: "commentary" } });
    yield* turn.write("answer", "**Two** files changed. The fir");
    expect(yield* client.until("audio Two files changed.")).toEqual([
      "transcript-final What changed?",
      "reply-started 1",
      "reply-text 1 Two files changed.",
      "audio Two files changed.",
    ]);
    const { messages } = yield* orchestrator.getThreadProjection(threadId);
    expect(messages.filter(({ role }) => role === "assistant")).toEqual([]);

    yield* turn.write("answer", "**Two** files changed. The first is `a.ts`.", { done: true });
    yield* turn.end("completed");
    expect(yield* client.until("reply-audio-finished 1")).toEqual([
      "reply-text 1 The first is a.ts.",
      "audio The first is a.ts.",
      "reply-audio-finished 1",
    ]);
    yield* awaitRunEnd(turn);
    const saved = (yield* orchestrator.getThreadProjection(threadId)).messages;
    const rowOf = (text: string) => saved.find((message) => message.text === text)?.id;
    const answer = rowOf("**Two** files changed. The first is `a.ts`.");
    expect(answer).toBeDefined();
    expect(client.rows).toEqual([
      ["What changed?", rowOf("What changed?")],
      ["Two files changed.", answer],
      ["The first is a.ts.", answer],
    ]);
  }).pipe(Effect.scoped),
);

it.effect("starts the answer to an interruption only after the interruption is handled", () => {
  let onTurn = (_fields: Record<string, unknown>) => {};
  const logger = Logger.make(({ message }) => {
    const [name, fields] = Array.isArray(message) ? message : [message];
    if (name === "streaming_voice.turn") onTurn(fields);
  });
  return Effect.gen(function* () {
    const logged = yield* Queue.unbounded<Record<string, unknown>>();
    onTurn = (fields) => Queue.offerUnsafe(logged, fields);
    const { hearing, hears, open, steers, turns } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Explain the plan.");
    const turn = yield* Queue.take(turns);
    yield* turn.write("old", "First we read. Then we wri");
    yield* client.until("audio First we read.");
    yield* TestClock.adjust("1 second");

    // A provider without partial text tells the client of the words only once they are final.
    yield* hears(ear, "Only the risks, please.");
    const steer = yield* Queue.take(steers);
    expect(steer.runId).toBe(turn.input.runId);
    yield* turn.emit({
      type: "steer.updated",
      driver: steer.providerThread.driver,
      threadId,
      runId: steer.runId,
      messageId: steer.message.messageId,
      status: "completed",
    });
    yield* turn.write("new", "There is one risk. ");
    yield* turn.write("old", "First we read. Then we write. Then we test. ");
    yield* client.until("audio Then we write. Then we test.");
    yield* client.interrupt(1);
    yield* turn.write("old", "First we read. Then we write. Then we test. Then we ship.", {
      done: true,
    });
    yield* turn.write("new", "There is one risk. It is small.", { done: true });
    yield* turn.end("completed");
    expect(yield* client.until("reply-audio-finished 2")).toEqual([
      "reply-interrupted 1",
      "reply-started 2",
      "reply-text 2 There is one risk.",
      "audio There is one risk.",
      "reply-text 2 It is small.",
      "audio It is small.",
      "reply-audio-finished 2",
    ]);
    yield* client.played(2);
    for (const ended of [
      { delivery: "started", end: "interrupted" },
      { delivery: "steered", end: "completed" },
    ]) {
      const { callId: _callId, delivery, end, ...measured } = yield* Queue.take(logged);
      expect({ delivery, end }).toEqual(ended);
      expect(Object.values(measured).every(Number.isInteger)).toBe(true);
    }
  }).pipe(Effect.scoped, Effect.provide(Logger.layer([logger])));
});

it.effect("answers words that join a silenced turn whose provider reports no reads", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, script, steers, turns } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Explain the plan.");
    const turn = yield* Queue.take(turns);
    yield* turn.write("old", "First we read. Then we wri");
    yield* client.until("audio First we read.");
    yield* client.interrupt(1);
    yield* turn.write("old", "First we read. Then we write.", { done: true });
    yield* TestClock.adjust("1 second");
    const taken = yield* Deferred.make<void>();
    script.steer = Deferred.await(taken);
    yield* hears(ear, "Only the risks, please.");
    yield* Queue.take(steers);
    yield* turn.write("new", "There is one risk.", { done: true });
    yield* hears(ear, "Mm", "partial");
    expect(yield* client.until("transcript-partial Mm")).toEqual([
      "reply-interrupted 1",
      "transcript-final Only the risks, please.",
      "transcript-partial Mm",
    ]);
    yield* Deferred.succeed(taken, undefined);
    expect(yield* client.until("reply-audio-finished 2")).toEqual([
      "reply-started 2",
      "reply-text 2 There is one risk.",
      "audio There is one risk.",
      "reply-audio-finished 2",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("never loosens the permissions that the user tightened during the call", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, orchestrator, turns } = yield* makeHarness;
    const runConfig = { ...start.runConfig, runtimeMode: "full-access" } as const;
    const client = yield* open({ ...start, runConfig });
    const ear = yield* Queue.take(hearing);
    // A request that an earlier call left in the queue can start before anyone speaks.
    const { thread } = yield* orchestrator.getThreadProjection(threadId);
    expect(thread.runtimeMode).toBe("full-access");
    const ask = Effect.fnUntraced(function* (request: string) {
      yield* hears(ear, request);
      const turn = yield* Queue.take(turns);
      yield* turn.write("a", "Done.", { done: true });
      yield* turn.end("completed");
      yield* awaitRunEnd(turn);
      return turn.input.runtimePolicy.runtimeMode;
    });
    expect(yield* ask("Clean up the branch.")).toBe("full-access");
    yield* setRuntimeMode(orchestrator, "approval-required");
    expect(yield* ask("Now clean up the tags.")).toBe("approval-required");

    yield* client.call.handle({ type: "configure", threadId, runConfig });
    expect(yield* ask("And the stashes.")).toBe("full-access");
  }).pipe(Effect.scoped),
);

it.effect("runs what a dropped call left over only with the permissions picked since", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, script, turns } = yield* makeHarness;
    // Claude queues what is sent during a turn.
    const runConfig = {
      ...start.runConfig,
      modelSelection: selection("claude"),
      runtimeMode: "full-access",
    } as const;
    const client = yield* open({ ...start, runConfig });
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Run the tests.");
    const first = yield* Queue.take(turns);
    expect(first.input.runtimePolicy.runtimeMode).toBe("full-access");
    const sending = yield* Queue.unbounded<void>();
    script.send = Queue.offer(sending, undefined);
    yield* hears(ear, "Then clean up.");
    yield* Queue.take(sending);
    script.send = Queue.offer(sending, undefined).pipe(Effect.andThen(Effect.never));
    yield* hears(ear, "And push it.");
    yield* Queue.take(sending);
    yield* Scope.close(client.scope, Exit.void);

    script.send = Effect.void;
    yield* open({
      ...start,
      runConfig: { ...runConfig, runtimeMode: "approval-required" },
      rejoinOf: client.call.callId,
    });
    yield* first.end("completed");
    for (const text of ["Then clean up.", "And push it."]) {
      const { end, input } = yield* Queue.take(turns);
      expect(input.message.text).toContain(text);
      expect(input.runtimePolicy.runtimeMode).toBe("approval-required");
      yield* end("completed");
    }
  }).pipe(Effect.scoped),
);

it.effect("goes on with a dropped call on its own thread, whose settings it keeps", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, turns } = yield* makeHarness;
    const client = yield* open();
    yield* client.until("ready");
    yield* Queue.take(hearing);
    yield* Scope.close(client.scope, Exit.void);

    const runConfig = {
      ...start.runConfig,
      modelSelection: selection("claude"),
      runtimeMode: "full-access",
    } as const;
    const again = yield* open({
      ...start,
      threadId: otherThreadId,
      runConfig,
      rejoinOf: client.call.callId,
    });
    expect(yield* again.until(`switched ${threadId}`)).toEqual(["ready", `switched ${threadId}`]);
    const ear = yield* Queue.take(hearing);
    const ask = Effect.fnUntraced(function* (request: string) {
      yield* hears(ear, request);
      const { end, input, write } = yield* Queue.take(turns);
      yield* write("a", "Done.", { done: true });
      yield* end("completed");
      yield* awaitRunEnd({ input });
      return [input.threadId, input.modelSelection.model, input.runtimePolicy.runtimeMode];
    });
    const ownSettings = [threadId, "codex-model", "approval-required"];
    expect(yield* ask("Clean up the branch.")).toEqual(ownSettings);
    // Picked for the thread that the client was on before it learned of the move.
    yield* again.call.handle({ type: "configure", threadId: otherThreadId, runConfig });
    expect(yield* ask("Now clean up the tags.")).toEqual(ownSettings);
    yield* again.call.handle({ type: "configure", threadId, runConfig });
    expect(yield* ask("And the stashes.")).toEqual([threadId, "claude-model", "full-access"]);
  }).pipe(Effect.scoped),
);

it.effect("does not wait long for an interruption that the client never sends", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, turns } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Hello there");
    const first = yield* Queue.take(turns);
    yield* first.write("a", "Hello.", { done: true });
    yield* first.end("completed");
    yield* client.until("reply-audio-finished 1");
    yield* hears(ear, "How are you?");
    const second = yield* Queue.take(turns);
    yield* second.write("a", "I am fine.", { done: true });
    yield* second.end("completed");
    yield* client.until("transcript-final How are you?");
    yield* TestClock.adjust("2 seconds");
    expect((yield* client.until("reply-audio-finished 2"))[0]).toBe("reply-started 2");
  }).pipe(Effect.scoped),
);

it.effect("keeps a ready answer back while the client may still interrupt the reply it plays", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, script, turns } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Read me both parts.");
    const turn = yield* Queue.take(turns);
    yield* turn.write("a", "Part one.", { done: true });
    yield* turn.write("b", "Part two.", { done: true });
    yield* turn.end("completed");
    yield* client.until("reply-audio-finished 2");

    const ready = yield* Deferred.make<void>();
    script.audio = Deferred.succeed(ready, undefined);
    yield* hears(ear, "Thanks, what is next?");
    const next = yield* Queue.take(turns);
    yield* next.write("a", "Nothing else.", { done: true });
    yield* Deferred.await(ready);
    yield* TestClock.adjust(0);
    yield* client.interrupt(1);
    expect(yield* client.until("audio Nothing else.")).toEqual([
      "transcript-final Thanks, what is next?",
      "reply-interrupted 1",
      "reply-interrupted 2",
      "reply-started 3",
      "reply-text 3 Nothing else.",
      "audio Nothing else.",
    ]);
    // It crossed the end of the reply, and the client waits for an answer all the same.
    yield* client.interrupt(1);
    yield* client.until("reply-interrupted 1");
  }).pipe(Effect.scoped),
);

it.effect("answers a request that had to wait for the running turn", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, turns } = yield* makeHarness;
    const client = yield* open({
      ...start,
      runConfig: { ...start.runConfig, modelSelection: selection("claude") },
    });
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Run the tests.");
    const first = yield* Queue.take(turns);
    expect(first.input.modelSelection.model).toBe("claude-model");
    yield* first.write("a", "Running them. ");
    yield* client.until("audio Running them.");
    yield* hears(ear, "And the linter.");
    yield* client.until("transcript-final And the linter.");
    yield* client.interrupt(1);
    yield* first.write("a", "Running them. All pass.", { done: true });
    yield* first.end("completed");
    const second = yield* Queue.take(turns);
    expect(second.input.message.text).toContain("And the linter.");
    yield* second.write("a", "The linter is clean.", { done: true });
    yield* second.end("completed");
    expect(yield* client.until("reply-audio-finished 2")).toEqual([
      "reply-interrupted 1",
      "reply-started 2",
      "reply-text 2 The linter is clean.",
      "audio The linter is clean.",
      "reply-audio-finished 2",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("says plainly that a turn failed and answers the next one", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, turns } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Summarize it.");
    yield* (yield* Queue.take(turns)).end("failed");
    const failed = yield* client.until("reply-audio-finished 1");
    expect(failed.filter((line) => line.startsWith("error"))).toHaveLength(1);
    expect(failed.join("\n")).toContain("audio Sorry, that request failed.");
    expect(failed.join("\n")).not.toContain("token_quota_exceeded");
    yield* client.played(1);

    yield* hears(ear, "Try again.");
    const second = yield* Queue.take(turns);
    yield* second.write("a", "Here it is.", { done: true });
    expect(yield* client.until("audio Here it is.")).toEqual([
      "transcript-final Try again.",
      "reply-started 2",
      "reply-text 2 Here it is.",
      "audio Here it is.",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("says that a turn waits for the user", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, turns } = yield* makeHarness;
    const client = yield* open();
    yield* hears(yield* Queue.take(hearing), "Delete the branch.");
    const turn = yield* Queue.take(turns);
    // Not finished, which must not hold back the notice.
    yield* turn.write("a", "One moment. ");
    yield* turn.emit({
      type: "runtime_request.updated",
      driver: turn.input.providerThread.driver,
      threadId,
      runtimeRequest: {
        id: RuntimeRequestId.make("request-1"),
        nodeId: turn.input.rootNodeId,
        providerTurnId: ProviderTurnId.make(`turn:${turn.input.attemptId}`),
        nativeRequestRef: null,
        kind: "command",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: yield* DateTime.now,
        resolvedAt: null,
      },
    });
    yield* client.until("audio I need your approval in the thread before I can go on.");
  }).pipe(Effect.scoped),
);

it.effect("follows the thread to the provider that the user switched to", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, orchestrator, turns } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Hello there");
    const first = yield* Queue.take(turns);
    yield* first.write("a", "Hello.", { done: true });
    yield* first.end("completed");
    yield* client.until("reply-audio-finished 1");
    yield* client.played(1);
    yield* awaitRunEnd(first);
    yield* orchestrator.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make("user-picks-claude"),
      threadId,
      modelSelection: selection("claude"),
    });
    // A turn that the user typed is not the call's to read out.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("user-types"),
      threadId,
      messageId: MessageId.make("typed"),
      text: "List the files.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const typed = yield* Queue.take(turns);
    yield* typed.write("a", "There are nine.", { done: true });
    yield* typed.end("completed");
    yield* awaitRunEnd(typed);
    yield* hears(ear, "Who are you now?");
    const second = yield* Queue.take(turns);
    expect(second.input.modelSelection.model).toBe("claude-model");
    yield* second.write("a", "Someone else. Now ");
    expect(yield* client.until("audio Someone else.")).toEqual([
      "transcript-final Who are you now?",
      "reply-started 2",
      "reply-text 2 Someone else.",
      "audio Someone else.",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("stops a presentation when the user talks between two segments", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, turns } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    const said: Array<string> = [];
    const gap = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const presenting = yield* client.call
      .present(
        Effect.fnUntraced(function* (say) {
          said.push(yield* say("Look at the diagram."));
          yield* Deferred.succeed(gap, undefined);
          yield* Deferred.await(resume);
          said.push(yield* say("Now the code."));
        }),
      )
      .pipe(Effect.forkScoped);
    yield* client.until("reply-audio-finished 1");
    expect(said).toEqual([]);
    yield* hears(ear, "Mm-hmm.");
    yield* client.until("transcript-final Mm-hmm.");
    yield* client.played(1);
    yield* Deferred.await(gap);
    expect(said).toEqual(["played"]);

    yield* hears(ear, "wait, what is that", "partial");
    expect(yield* Fiber.join(presenting)).toBe("stopped");
    yield* client.until("transcript-partial wait, what is that");
    yield* hears(ear, "Wait, what is that box?");
    const turn = yield* Queue.take(turns);
    // The hum was no request.
    expect(turn.input.message.text).toContain("Wait, what is that box?");
    yield* turn.write("a", "It is the server.", { done: true });
    expect(yield* client.until("audio It is the server.")).toEqual([
      "transcript-final Wait, what is that box?",
      "reply-started 2",
      "reply-text 2 It is the server.",
      "audio It is the server.",
    ]);
  }).pipe(Effect.scoped),
);

it.effect(
  "announces a reply together with its first audio, and an interruption ends a segment",
  () =>
    Effect.gen(function* () {
      const { hearing, hears, open, script } = yield* makeHarness;
      const client = yield* open();
      yield* client.until("ready");
      const asked = yield* Deferred.make<void>();
      const spoken = yield* Deferred.make<void>();
      script.audio = Deferred.succeed(asked, undefined).pipe(
        Effect.andThen(Deferred.await(spoken)),
      );
      const presenting = yield* client.call
        .present((say) => say("Look here.").pipe(Effect.asVoid))
        .pipe(Effect.forkScoped);
      yield* Deferred.await(asked);
      // The client takes everything that is ready, and the reply is not among it.
      yield* hears(yield* Queue.take(hearing), "Mm", "partial");
      expect(yield* client.until("transcript-partial Mm")).toEqual(["transcript-partial Mm"]);
      yield* Deferred.succeed(spoken, undefined);
      expect(yield* client.until("audio Look here.")).toEqual([
        "reply-started 1",
        "reply-text 1 Look here.",
        "audio Look here.",
      ]);
      yield* client.interrupt(1);
      expect(yield* Fiber.join(presenting)).toBe("stopped");
      yield* client.until("reply-interrupted 1");
    }).pipe(Effect.scoped),
);

it.effect("reconnects speech that drops, and ends the call when it cannot hear any more", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, script, turns, voices } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* client.until("ready");
    const voice = yield* Queue.take(voices);
    yield* hears(ear, "Tell me a story.");
    const turn = yield* Queue.take(turns);
    yield* turn.write("a", "Once upon a time. ");
    yield* client.until("audio Once upon a time.");
    yield* Queue.fail(voice.events, lost);
    const cut = yield* client.until(
      "error Part of the reply could not be spoken. All of it is in the thread.",
    );
    expect(cut[0]).toBe("reply-interrupted 1");
    yield* Deferred.await(voice.closed);
    yield* turn.write("b", "The next message is heard again.", { done: true });
    yield* client.until("reply-audio-finished 2");
    yield* client.played(2);

    yield* TestClock.adjust("1 minute");
    yield* Queue.fail(ear.events, lost);
    const secondEar = yield* Queue.take(hearing);
    yield* hears(secondEar, "Go on, please.");
    yield* client.until("transcript-final Go on, please.");
    script.refuseHearing = true;
    yield* Queue.fail(secondEar.events, lost);
    yield* client.until("closed The connection to the speech provider was lost.");
    yield* client.ended;
  }).pipe(Effect.scoped),
);

it.effect("keeps a held call and its provider session until the call stops", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, orchestrator, service, sessions, turns, voices } =
      yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Hello there");
    const turn = yield* Queue.take(turns);
    yield* turn.write("a", "Hello.", { done: true });
    yield* turn.end("completed");
    yield* client.until("reply-audio-finished 1");
    yield* client.played(1);
    const { providerSessions } = yield* orchestrator.getThreadProjection(threadId);
    const sessionId = providerSessions[0]!.id;
    yield* TestClock.adjust("1 hour");
    yield* client.call.hear(new Uint8Array(2));
    yield* Queue.take(ear.audio);
    expect(yield* sessions.isLive(sessionId)).toBe(true);

    yield* hears(ear, "One more thing.");
    const last = yield* Queue.take(turns);
    yield* last.write("a", "Yes? Tell ");
    yield* client.until("audio Yes?");
    yield* client.call.handle({ type: "stop" });
    expect(yield* client.until("closed")).toEqual(["reply-interrupted 2", "closed"]);
    yield* client.ended;
    yield* Deferred.await(ear.closed);
    yield* Deferred.await((yield* Queue.take(voices)).closed);
    expect((yield* service.find(threadId))._tag).toBe("None");
    yield* last.end("completed");
    yield* awaitRunEnd(last);
    yield* TestClock.adjust("1 hour");
    expect(yield* sessions.isLive(sessionId)).toBe(false);
  }).pipe(Effect.scoped),
);

it.effect(
  "hands a thread's call over, but never to a client that only comes back for its own",
  () =>
    Effect.gen(function* () {
      const { awaitRunEnd, hearing, hears, open, service, turns } = yield* makeHarness;
      const phone = yield* open();
      yield* hears(yield* Queue.take(hearing), "Check both files.");
      const turn = yield* Queue.take(turns);
      yield* turn.write("a", "The first is fine.", { done: true });
      yield* phone.until("reply-audio-finished 1");
      yield* phone.played(1);
      yield* Scope.close(phone.scope, Exit.void);
      yield* turn.write("b", "The second is broken.", { done: true });
      yield* turn.end("completed");
      yield* awaitRunEnd(turn);
      const back = { ...start, rejoinOf: phone.call.callId };
      const again = yield* open(back);
      expect(yield* again.until("reply-audio-finished 1")).toEqual([
        "ready",
        "reply-started 1",
        "reply-text 1 The second is broken.",
        "audio The second is broken.",
        "reply-audio-finished 1",
      ]);
      yield* again.played(1);
      yield* hears(yield* Queue.take(hearing), "Can you fix it?");
      const fix = yield* Queue.take(turns);

      const desktop = yield* open({ ...start, attemptId: otherAttemptId });
      expect(yield* again.until("closed")).toEqual(["transcript-final Can you fix it?", "closed"]);
      yield* fix.write("a", "It is fixed.", { done: true });
      expect(yield* desktop.until("audio It is fixed.")).toEqual([
        "ready",
        "reply-started 1",
        "reply-text 1 It is fixed.",
        "audio It is fixed.",
      ]);
      const refused = yield* Effect.flip(service.open(back));
      expect(refused._tag).toBe("StreamingVoiceOnAnotherDeviceError");
      expect(refused.message).toBe(
        "This thread is on a call on another device. End that one first.",
      );

      expect(yield* service.end(threadId)).toBe(true);
      yield* desktop.until("closed");
      expect(yield* service.end(threadId)).toBe(false);
      // The server can have forgotten the call, for example after a restart.
      yield* (yield* open({ ...start, rejoinOf: "a-forgotten-call" })).until("ready");
    }).pipe(Effect.scoped),
);

it.effect("keeps only minutes of audio for a client that does not take it", () =>
  Effect.gen(function* () {
    const { script, service, voices } = yield* makeHarness;
    const call = yield* service.open(start);
    const { events } = yield* Queue.take(voices);
    const second = 1024 * 1024;
    let offered = 0;
    const flowing = yield* Deferred.make<void>();
    script.audio = Queue.offer(events, {
      type: "audio",
      contextId: "context-1",
      pcm: new Uint8Array(second),
      words: [],
    }).pipe(
      Effect.tap(() => {
        offered += 1;
        return offered === 8 ? Deferred.succeed(flowing, undefined) : Effect.void;
      }),
      Effect.repeat({ times: 19 }),
    );
    yield* call.present((say) => say("A long story.").pipe(Effect.asVoid)).pipe(Effect.forkScoped);
    yield* Deferred.await(flowing);
    yield* TestClock.adjust(0);
    // Eight megabytes wait for the client, one is being taken, and the fake provider keeps four.
    expect(offered).toBeLessThanOrEqual(13);

    const bytes = yield* call.frames.pipe(
      Stream.takeUntil(
        (frame) => !(frame instanceof Uint8Array) && frame.type === "reply-audio-finished",
      ),
      Stream.runFold(
        () => 0,
        (sum, frame) => sum + (frame instanceof Uint8Array ? frame.byteLength : 0),
      ),
    );
    expect(bytes).toBe(20 * second + "A long story.".length);
  }).pipe(Effect.scoped),
);

it.effect("gives a request its own turn when the running one has other permissions", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, orchestrator, steers, turns } = yield* makeHarness;
    const client = yield* open({
      ...start,
      runConfig: { ...start.runConfig, runtimeMode: "full-access" },
    });
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Read the plan.");
    const first = yield* Queue.take(turns);
    yield* first.write("a", "Reading it. ");
    yield* client.until("audio Reading it.");
    yield* setRuntimeMode(orchestrator, "approval-required");
    yield* TestClock.adjust("1 second");
    yield* hears(ear, "And clean up the files.");
    yield* client.until("transcript-final And clean up the files.");
    yield* client.interrupt(1);
    yield* orchestrator.streamStoredEventsFrom({ threadId, eventType: "run.created" }).pipe(
      Stream.takeUntil(
        ({ event }) => event.type === "run.created" && event.payload.status === "queued",
      ),
      Stream.runDrain,
    );
    yield* first.end("completed");
    const second = yield* Queue.take(turns);
    expect(second.input.message.text).toContain("And clean up the files.");
    expect(second.input.runtimePolicy.runtimeMode).toBe("approval-required");
    expect(yield* Queue.size(steers)).toBe(0);
    yield* second.write("a", "May I?", { done: true });
    yield* client.until("audio May I?");
  }).pipe(Effect.scoped),
);

it.effect("stops a turn that a request joined just as its permissions were tightened", () =>
  Effect.gen(function* () {
    const { hearing, hears, interrupts, open, orchestrator, script, turns } = yield* makeHarness;
    const client = yield* open({
      ...start,
      runConfig: { ...start.runConfig, runtimeMode: "full-access" },
    });
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Read the plan.");
    const turn = yield* Queue.take(turns);
    yield* turn.write("a", "Reading it.", { done: true });
    yield* client.until("reply-audio-finished 1");
    yield* client.played(1);
    // Between the engine's look at the turn and the moment the request reaches the thread.
    script.send = Effect.orDie(setRuntimeMode(orchestrator, "approval-required"));
    yield* hears(ear, "And clean up the files.");
    expect((yield* Queue.take(interrupts)).providerThread.appThreadId).toBe(threadId);
    yield* client.until("audio Sorry, that did not reach the thread. Please say it again.");
  }).pipe(Effect.scoped),
);

it.effect("does not undo a stricter mode that was set while newer settings waited", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, orchestrator, script, turns } = yield* makeHarness;
    const runConfig = { ...start.runConfig, runtimeMode: "full-access" } as const;
    const client = yield* open({ ...start, runConfig });
    const ear = yield* Queue.take(hearing);
    const sending = yield* Deferred.make<void>();
    const sent = yield* Deferred.make<void>();
    script.send = Deferred.succeed(sending, undefined).pipe(Effect.andThen(Deferred.await(sent)));
    yield* hears(ear, "Read the plan.");
    yield* Deferred.await(sending);
    yield* client.call.handle({ type: "configure", threadId, runConfig });
    yield* setRuntimeMode(orchestrator, "approval-required");
    script.send = Effect.void;
    yield* Deferred.succeed(sent, undefined);
    const first = yield* Queue.take(turns);
    yield* first.end("completed");
    yield* awaitRunEnd(first);
    yield* hears(ear, "And clean up the files.");
    expect((yield* Queue.take(turns)).input.runtimePolicy.runtimeMode).toBe("approval-required");
  }).pipe(Effect.scoped),
);

it.effect.each([
  "the user hung up",
  "another client took over",
  "another client came next",
] as const)("never sends what was not sent when %s", (how) =>
  Effect.gen(function* () {
    const { hearing, hears, open, script, turns } = yield* makeHarness;
    const client = yield* open();
    const sending = yield* Deferred.make<void>();
    script.send = Deferred.succeed(sending, undefined).pipe(Effect.andThen(Effect.never));
    yield* hears(yield* Queue.take(hearing), "Clean up the files.");
    yield* Deferred.await(sending);
    if (how === "the user hung up") yield* client.call.handle({ type: "stop" });
    if (how === "another client came next") yield* Scope.close(client.scope, Exit.void);
    script.send = Effect.void;
    yield* open({ ...start, attemptId: otherAttemptId });
    yield* hears(yield* Queue.take(hearing), "What time is it?");
    const { input } = yield* Queue.take(turns);
    expect(input.message.text).toContain("What time is it?");
    expect(input.message.text).not.toContain("Clean up the files.");
  }).pipe(Effect.scoped),
);

it.effect("keeps an answer that began before the provider said it had read the question", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, script, steers, turns } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Question one.");
    const turn = yield* Queue.take(turns);
    yield* turn.write("one", "Answer one.", { done: true });
    yield* client.until("reply-audio-finished 1");
    yield* TestClock.adjust("1 second");
    const taken = yield* Deferred.make<void>();
    script.steer = Deferred.await(taken);
    yield* hears(ear, "Question two.");
    yield* Queue.take(steers);
    const spoken = yield* Deferred.make<void>();
    script.audio = Deferred.succeed(spoken, undefined);
    yield* turn.write("two", "Answer two.", { done: true });
    yield* Deferred.await(spoken);
    yield* Deferred.succeed(taken, undefined);
    yield* TestClock.adjust(0);
    yield* client.interrupt(1);
    expect(yield* client.until("audio Answer two.")).toEqual([
      "transcript-final Question two.",
      "reply-interrupted 1",
      "reply-started 2",
      "reply-text 2 Answer two.",
      "audio Answer two.",
    ]);
  }).pipe(Effect.scoped),
);

it.effect.each(["reports that it read it", "only takes it"] as const)(
  "keeps to itself what the user typed into the turn, when the provider %s",
  (how) =>
    Effect.gen(function* () {
      const { hearing, hears, open, orchestrator, script, steers, turns } = yield* makeHarness;
      const client = yield* open();
      const ear = yield* Queue.take(hearing);
      yield* hears(ear, "Check the tests.");
      const turn = yield* Queue.take(turns);
      yield* turn.write("first", "One moment.", { done: true });
      yield* client.until("reply-audio-finished 1");
      yield* client.played(1);
      const settled = yield* Deferred.make<void>();
      // Until then, only the report tells of it.
      if (how !== "only takes it") script.steer = Deferred.await(settled);
      const read = Effect.fnUntraced(function* () {
        const { message, providerThread, runId } = yield* Queue.take(steers);
        if (how !== "only takes it")
          yield* turn.emit({
            type: "steer.updated",
            driver: providerThread.driver,
            threadId,
            runId,
            messageId: message.messageId,
            status: "completed",
            atPromptStart: true,
          });
        yield* TestClock.adjust("1 second");
      });
      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("typed"),
        threadId,
        messageId: MessageId.make("typed"),
        text: "What is my salary?",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: turn.input.runId },
        createdBy: "user",
        creationSource: "web",
      });
      yield* read();
      yield* turn.write("typed", "It is a secret.", { done: true });
      yield* orchestrator.streamStoredEventsFrom({ threadId, eventType: "message.updated" }).pipe(
        Stream.takeUntil(
          ({ event }) =>
            event.type === "message.updated" && event.payload.text === "It is a secret.",
        ),
        Stream.runDrain,
      );
      yield* TestClock.adjust("1 second");
      yield* hears(ear, "Mm", "partial");
      expect(yield* client.until("transcript-partial Mm")).toEqual(["transcript-partial Mm"]);
      yield* Deferred.succeed(settled, undefined);
      yield* hears(ear, "Are they green?");
      yield* read();
      yield* turn.write("spoken", "They are green.", { done: true });
      yield* turn.end("completed");
      const got = yield* client.until("audio They are green.");
      expect(got.join("\n")).not.toContain("secret");
    }).pipe(Effect.scoped),
);

it.effect("reads out the rest of an answer that a server restart cut", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, restartServer, turns } = yield* makeHarness;
    const client = yield* open();
    yield* hears(yield* Queue.take(hearing), "Check both files.");
    const cut = yield* Queue.take(turns);
    yield* cut.write("a", "The first is fine. The sec");
    yield* client.until("audio The first is fine.");
    yield* Scope.close(client.scope, Exit.void);
    yield* restartServer;
    // T3 goes on with the turn in a new run, and tries again when that does not start.
    const failed = yield* Queue.take(turns);
    const again = yield* open({
      ...start,
      attemptId: otherAttemptId,
      rejoinOf: client.call.callId,
    });
    yield* failed.end("dropped");
    yield* awaitRunEnd(failed);
    yield* TestClock.adjust("61 seconds");
    const rest = yield* Queue.take(turns);
    expect(new Set([cut, failed, rest].map(({ input }) => input.runId)).size).toBe(3);
    yield* rest.write("b", "The second is broken.", { done: true });
    yield* rest.end("completed");
    expect(yield* again.until("reply-audio-finished 1")).toEqual([
      "ready",
      "reply-started 1",
      "reply-text 1 The second is broken.",
      "audio The second is broken.",
      "reply-audio-finished 1",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("ends a presentation that another one replaces while it plays", () =>
  Effect.gen(function* () {
    const { open } = yield* makeHarness;
    const client = yield* open();
    const present = (text: string) =>
      client.call.present((say) => say(text).pipe(Effect.asVoid)).pipe(Effect.forkScoped);
    const first = yield* present("The old plan.");
    yield* client.until("reply-audio-finished 1");
    yield* present("The new plan.");
    expect(yield* Fiber.join(first)).toBe("stopped");
    expect(yield* client.until("audio The new plan.")).toEqual([
      "reply-interrupted 1",
      "reply-started 2",
      "reply-text 2 The new plan.",
      "audio The new plan.",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("tells a client that comes back of the answer it is owed only after ready", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, script, turns } = yield* makeHarness;
    const client = yield* open();
    yield* hears(yield* Queue.take(hearing), "Read this.");
    const turn = yield* Queue.take(turns);
    yield* Scope.close(client.scope, Exit.void);
    yield* turn.write("a", "It says hello.", { done: true });
    yield* turn.end("completed");
    yield* awaitRunEnd(turn);
    const connected = yield* Deferred.make<void>();
    const spoken = yield* Deferred.make<void>();
    script.connect = Deferred.await(connected);
    script.audio = Deferred.succeed(spoken, undefined);
    const again = yield* open({ ...start, rejoinOf: client.call.callId });
    yield* Deferred.await(spoken);
    yield* TestClock.adjust(0);
    yield* Deferred.succeed(connected, undefined);
    expect(yield* again.until("audio It says hello.")).toEqual([
      "ready",
      "reply-started 1",
      "reply-text 1 It says hello.",
      "audio It says hello.",
    ]);
  }).pipe(Effect.scoped),
);

it.effect.each(["stop", "takeover", "end", "drop", "all at once", "lost speech"] as const)(
  "lets go of everything after: %s",
  (how) =>
    Effect.gen(function* () {
      const { hearing, hears, held, open, orchestrator, script, service, turns, voices } =
        yield* makeHarness;
      const client = yield* open();
      const ear = yield* Queue.take(hearing);
      const voice = yield* Queue.take(voices);
      yield* hears(ear, "Tell me a story.");
      const turn = yield* Queue.take(turns);
      yield* turn.write("a", "Once upon a time. ");
      yield* client.until("audio Once upon a time.");
      expect(held).toEqual({ subscriptions: 1, sessions: 1 });

      const other = { ...start, attemptId: otherAttemptId };
      const stop = client.call.handle({ type: "stop" });
      const drop = Scope.close(client.scope, Exit.void);
      if (how === "stop") yield* stop;
      if (how === "takeover") yield* open(other);
      if (how === "end") yield* service.end(threadId);
      if (how === "drop") yield* drop;
      if (how === "all at once")
        yield* Effect.all([open(other), stop, service.end(threadId), drop], {
          concurrency: "unbounded",
        });
      if (how === "lost speech") {
        script.refuseHearing = true;
        yield* Queue.fail(ear.events, lost);
      }
      if (how !== "drop" && how !== "all at once") {
        const last = yield* client.until(
          how === "lost speech" ? `closed ${lost.message}` : "closed",
        );
        expect(last.at(-2)).toBe("reply-interrupted 1");
        yield* client.ended;
      }
      yield* Deferred.await(ear.closed);
      yield* Deferred.await(voice.closed);
      // Whichever call came last is the only one left, and ends in turn.
      yield* service.end(threadId);
      expect(held).toEqual({ subscriptions: 0, sessions: 0 });
      expect(Option.isNone(yield* service.find(threadId))).toBe(true);
      const late = client.call.present(() => Effect.never, { answers: turn.input.runId });
      expect(yield* late).toBe("stopped");

      // The thread's own work went on, and the thread takes calls again.
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      expect(runs.map(({ status }) => status)).toEqual(["running"]);
      script.refuseHearing = false;
      yield* (yield* open(other)).until("ready");
    }).pipe(Effect.scoped),
);

it.effect("says nothing between the steps of a presentation, nor its request's final reply", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, turns } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Walk me through it.");
    const turn = yield* Queue.take(turns);
    yield* turn.write("intro", "Here we go. ");
    yield* client.until("audio Here we go.");
    const next = yield* Deferred.make<void>();
    const presenting = yield* client.call
      .present(
        Effect.fnUntraced(function* (say) {
          yield* say("Step one.");
          yield* Deferred.await(next);
          yield* say("Step two.");
        }),
        { answers: turn.input.runId },
      )
      .pipe(Effect.forkScoped);
    yield* client.until("reply-audio-finished 2");
    yield* client.played(1);
    yield* client.played(2);
    yield* turn.write("final", "I showed you two steps.", { done: true });
    yield* turn.end("completed");
    yield* awaitRunEnd(turn);
    yield* Deferred.succeed(next, undefined);
    // The final reply was the third, and nobody hears of it.
    expect(yield* client.until("reply-audio-finished 4")).toEqual([
      "reply-started 4",
      "reply-text 4 Step two.",
      "audio Step two.",
      "reply-audio-finished 4",
    ]);
    yield* client.played(4);
    expect(yield* Fiber.join(presenting)).toBe("finished");

    yield* hears(ear, "What comes next?");
    const later = yield* Queue.take(turns);
    yield* later.write("a", "Lunch.", { done: true });
    expect((yield* client.until("audio Lunch.")).join("\n")).not.toContain("two steps");
  }).pipe(Effect.scoped),
);

it.effect("speaks the reply after all when no step of its presentation was heard", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, turns } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Walk me through it.");
    const turn = yield* Queue.take(turns);
    const over = yield* Deferred.make<void>();
    const presenting = yield* client.call
      .present(() => Deferred.await(over), { answers: turn.input.runId })
      .pipe(Effect.forkScoped);
    yield* TestClock.adjust(0);
    yield* turn.write("final", "There is nothing to show.", { done: true });
    yield* turn.end("completed");
    yield* awaitRunEnd(turn);
    yield* hears(ear, "Mm", "partial");
    expect((yield* client.until("transcript-partial Mm")).join("\n")).not.toContain("nothing");
    yield* Deferred.succeed(over, undefined);
    yield* Fiber.join(presenting);
    yield* client.until("audio There is nothing to show.");
  }).pipe(Effect.scoped),
);

it.effect("keeps the mode that the user sets just as the call sets its own", () =>
  Effect.gen(function* () {
    const { open, orchestrator, script } = yield* makeHarness;
    script.setMode = Effect.suspend(() => {
      script.setMode = Effect.void;
      return Effect.orDie(setRuntimeMode(orchestrator, "auto-accept-edits"));
    });
    yield* open({ ...start, runConfig: { ...start.runConfig, runtimeMode: "full-access" } });
    const { thread } = yield* orchestrator.getThreadProjection(threadId);
    expect(thread.runtimeMode).toBe("auto-accept-edits");
  }).pipe(Effect.scoped),
);
