import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  liveVoiceHandoffMessageId,
  liveVoiceMessageId,
  type LiveVoiceCue,
  type LiveVoiceEvent,
  type LiveVoiceHandoffConfig,
} from "@t3tools/contracts/liveVoice";
import { PREFERRED_DEFAULT_CODEX_MODELS } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { fitsLiveVoiceText } from "@t3tools/shared/liveVoiceText";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import type * as Types from "effect/Types";

import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "../speech/CloudSpeech.ts";
import * as StageService from "../stage/StageService.ts";
import * as HtmlRenderOwners from "../htmlRender/HtmlRenderOwners.ts";
import * as Calls from "../../testkit/story/Calls.ts";
import * as StubAdapter from "../../testkit/story/StubAdapter.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  answerDecisions,
  readDecisionsBody,
  readSaid,
  type SpokenMeaning,
} from "../../testkit/DecisionsFixture.ts";
import { layerNoStreamingCalls } from "../../testkit/StreamingVoiceTestkit.ts";
import { VOICE_HANDOFF_CONTEXT } from "./liveVoiceContext.ts";
import * as LiveVoiceDecisions from "./LiveVoiceDecisions.ts";
import * as LiveVoiceService from "./LiveVoiceService.ts";

const threadId = ThreadId.make("thread-voice");
const projectId = ProjectId.make("project-voice");
const nativeThreadId = "native:codex:thread-voice";
const voiceSessionId = ProviderSessionId.make(`live-voice:${threadId}:codex`);

const handoffConfig = (
  instanceId: string,
  runtimeMode: LiveVoiceHandoffConfig["runtimeMode"],
): LiveVoiceHandoffConfig => ({
  modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model: `${instanceId}-model` },
  runtimeMode,
  interactionMode: "default",
});

interface HarnessOptions {
  /** The provider the thread runs on. */
  readonly threadOn?: string;
  /** Codex accounts beside "codex". */
  readonly accounts?: ReadonlyArray<string>;
  /** Adds "codex-auto" over these members, with allowance left on `best` for one model only. */
  readonly pool?: { readonly members: ReadonlyArray<string>; readonly best?: string };
  /** What the last status check found, by account. The others are signed in. */
  readonly checks?: Readonly<Record<string, "signed out" | "not checked">>;
}

const POOL_MODEL = PREFERRED_DEFAULT_CODEX_MODELS.at(-1)!;
const nativeThreadOn = (instanceId: string) => `native:${instanceId}:${threadId}`;

const makeHarnessWith = Effect.fnUntraced(function* (options: HarnessOptions) {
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
    failures: new Map<string, OrchestrationV2ProviderFailure>(),
    beforeReadFailure: undefined as
      | Effect.Effect<void, Orchestrator.OrchestratorV2Error>
      | undefined,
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
    /** Runs once, after a settings command reads the thread's position. */
    afterSequenceRead: undefined as Effect.Effect<void> | undefined,
    /** Refuses a mode update through the same error channel as the orchestrator. */
    refuseMode: false,
    /** Runs once, before a typed message is given to the call. */
    beforeTyped: undefined as Effect.Effect<void> | undefined,
    beforeDispatch: Effect.void,
    /** Runs once, while the prompts of a turn are read to find the call that asked for it. */
    beforePrompts: undefined as Effect.Effect<void> | undefined,
    /** Runs once, while a change of the Stage is being prepared. */
    beforeStage: undefined as Effect.Effect<void> | undefined,
    /** Fails reads of a single steer's row until `failed` reaches `until`. */
    steerReads: { failed: 0, until: 0 },
  };
  const steered = yield* Queue.unbounded<string>();
  const steers: Array<ProviderAdapter.ProviderAdapterSteerInput> = [];
  const lateSteer = yield* Deferred.make<void>();
  const unloaded: Array<ProviderSessionId | null> = [];
  const opened: Array<ProviderAdapter.ProviderAdapterOpenSessionInput> = [];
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
        if (staleThreads > 0) {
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
  const { accounts = [], checks = {}, pool, threadOn = "codex" } = options;
  let poolBest = pool?.best;
  /** Accounts whose session does not open. */
  const failingOpens = new Set<string>();
  const keys = ["codex", "claude", ...accounts, ...(pool === undefined ? [] : ["codex-auto"])];
  const adapters = keys.map((key) => {
    const adapter = StubAdapter.make({
      key,
      config:
        key === "claude"
          ? {
              driver: "claudeAgent",
              // As in the real one, a live session keeps its permissions.
              capabilities: { sessions: { supportsRuntimeModeSwitchInSession: false } },
            }
          : { driver: "codex" },
      calls,
      turns: new Map(),
    });
    return {
      ...adapter,
      ...(key === "codex-auto"
        ? {
            previewPoolSelection: (selection: ModelSelection) =>
              Effect.succeed(
                poolBest === undefined || selection.model !== POOL_MODEL
                  ? undefined
                  : {
                      accountRef: ProviderInstanceId.make(poolBest),
                      modelSelection: selection,
                    },
              ),
          }
        : {}),
      openSession: (input) =>
        Effect.suspend(() => {
          opened.push(input);
          return failingOpens.has(key)
            ? Effect.fail(codexError(`401 Unauthorized on ${key}`))
            : adapter.openSession(input);
        }).pipe(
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
                unloadThread: ({ providerThread }) =>
                  Effect.sync(() => {
                    unloaded.push(providerThread.providerSessionId);
                  }),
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
                  steers.push(turn);
                  yield* Queue.offer(steered, turn.message.text.replace(VOICE_HANDOFF_CONTEXT, ""));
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
                    turn.message.text.replace(VOICE_HANDOFF_CONTEXT, "").endsWith(text),
                  );
                  const replies = script.replies.get(prompt ?? "") ?? [{ text: "The tests pass." }];
                  const scope = {
                    threadId: turn.threadId,
                    runId: turn.runId,
                    nodeId: turn.rootNodeId,
                  };
                  const terminal = {
                    type: "turn.terminal",
                    driver: runtime.driver,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId,
                    runOrdinal: turn.runOrdinal,
                    threadDisposition: "reusable",
                  } as const;
                  const request = turn.message.text.replace(VOICE_HANDOFF_CONTEXT, "");
                  const ending = script.endings.get(request);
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
                          failure: script.failures.get(request) ?? {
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
  /** What OpenAI answers a request that was handed over, once a test has turned decisions on. */
  const openai = {
    asked: 0,
    /** The threads of the last request. */
    threads: [] as ReadonlyArray<string>,
    reply: (_request: HttpClientRequest.HttpClientRequest): Effect.Effect<Response> =>
      Effect.succeed(new Response(null, { status: 500 })),
  };
  const layerDecisions = LiveVoiceDecisions.layer.pipe(
    Layer.provide(CloudSpeech.layer),
    Layer.provide(SecretResolver.layer),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.suspend(() => {
            openai.asked += 1;
            return openai.reply(request);
          }).pipe(Effect.map((response) => HttpClientResponse.fromWeb(request, response))),
        ),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerServerSettings = ServerSettings.layerTest({
    promptSuggestionsEnabled: false,
    providerInstances: Object.fromEntries(
      adapters.map(({ instanceId, driver }) => [
        instanceId,
        {
          driver,
          enabled: true,
          ...(instanceId === "codex-auto" ? { config: { autoPoolMemberIds: pool?.members } } : {}),
        },
      ]),
    ),
  }).pipe(Layer.orDie);
  const runtime = yield* Layer.build(
    LiveVoiceService.layer.pipe(
      Layer.provide(layerDecisions),
      Layer.provide(layerNoStreamingCalls),
      Layer.provide(
        Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.map(ThreadManagementService.ThreadManagementService, (threads) =>
            ThreadManagementService.ThreadManagementService.of({
              ...threads,
              dispatch: (command) =>
                script.refuseMode && command.type === "thread.runtime-mode.set"
                  ? Effect.fail(
                      new Orchestrator.OrchestratorDispatchError({
                        commandId: command.commandId,
                        commandType: command.type,
                        cause: "Mode update was refused.",
                      }),
                    )
                  : threads.dispatch(command),
              sendToThread: (input) =>
                script.beforeDispatch.pipe(Effect.andThen(threads.sendToThread(input))),
              getThreadEventSequence: (id) =>
                threads.getThreadEventSequence(id).pipe(
                  Effect.tap(() => {
                    const hook = script.afterSequenceRead;
                    script.afterSequenceRead = undefined;
                    return hook ?? Effect.void;
                  }),
                ),
              getThreadRecords: (id, fields, filter) =>
                Effect.suspend(() => {
                  if (
                    filter?.turnItemTypes?.[0] === "error" &&
                    script.beforeReadFailure !== undefined
                  ) {
                    const action = script.beforeReadFailure;
                    script.beforeReadFailure = undefined;
                    return action;
                  }
                  const prompts = script.beforePrompts;
                  if (prompts !== undefined && filter?.turnItemTypes?.[0] === "user_message") {
                    script.beforePrompts = undefined;
                    return prompts;
                  }
                  const hook = script.beforeTyped;
                  if (hook === undefined || !filter?.messageIds?.[0]?.startsWith("voice:typed:"))
                    return Effect.void;
                  script.beforeTyped = undefined;
                  return hook;
                }).pipe(
                  Effect.andThen(threads.getThreadRecords(id, fields, filter)),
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
          ProviderAdapterRegistry.layerFromAdapters(adapters, {
            getSnapshot: (instanceId) =>
              Effect.succeed({
                instanceId,
                driver: ProviderDriverKind.make("codex"),
                enabled: true,
                version: null,
                checkedAt: "2026-01-01T00:00:00.000Z",
                models: [],
                slashCommands: [],
                skills: [],
                ...{
                  "signed in": {
                    installed: true,
                    status: "ready",
                    auth: { status: "authenticated" },
                  } as const,
                  "signed out": {
                    installed: true,
                    status: "error",
                    auth: { status: "unauthenticated" },
                  } as const,
                  "not checked": {
                    installed: false,
                    status: "warning",
                    auth: { status: "unknown" },
                  } as const,
                }[checks[instanceId] ?? "signed in"],
              } satisfies ServerProvider),
          }),
          {
            layerServerSettings,
            databaseLayer: layerDatabase,
            wrapProjectionStore: (store) => ({
              ...store,
              findThread: (id) =>
                Effect.suspend(() => {
                  const hook = script.beforeStage ?? Effect.void;
                  script.beforeStage = undefined;
                  return hook;
                }).pipe(Effect.andThen(store.findThread(id))),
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
      Layer.provideMerge(HtmlRenderOwners.layer),
      Layer.provideMerge(ProjectStore.layer),
      Layer.provideMerge(
        ProviderRegistryMock.layer(
          adapters.map(({ driver, instanceId }) => ({
            driver,
            instanceId,
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00.000Z",
            version: null,
            slashCommands: [],
            skills: [],
            models:
              instanceId === "codex"
                ? [
                    { slug: "gpt-6-sol", name: "Sol", isCustom: false, capabilities: null },
                    { slug: "gpt-6-inkling", name: "Inkling", isCustom: false, capabilities: null },
                  ]
                : [],
          })),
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
  yield* Context.get(runtime, HtmlRenderOwners.HtmlRenderOwners).record(threadId, "p1");
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-voice-thread"),
    threadId,
    projectId,
    title: "Voice call",
    modelSelection: handoffConfig(threadOn, "approval-required").modelSelection,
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
  /** Turns decisions on, and has OpenAI make this of what the user says. */
  const means = (meaningOf: (said: string) => SpokenMeaning) =>
    settings
      .updateSettings({
        liveVoiceDecisionsEnabled: true,
        cloudSpeechCredentials: { openai: "sk-test" },
      })
      .pipe(
        Effect.andThen(
          Effect.sync(() => {
            openai.reply = (request) => {
              const { questions } = readDecisionsBody(request);
              const { choices = [] } = questions.find(({ name }) => name === "thread") ?? {};
              openai.threads = choices.map(({ description }) => description);
              const meaning = meaningOf(readSaid(request));
              return Effect.succeed(answerDecisions(request, meaning));
            };
          }),
        ),
      );
  return {
    service: Context.get(runtime, LiveVoiceService.LiveVoiceService),
    realtime,
    settings,
    stage: Context.get(runtime, StageService.StageService),
    openai,
    setThreadModes: Effect.fnUntraced(function* (
      changeId: string,
      runtimeMode: LiveVoiceHandoffConfig["runtimeMode"],
      interactionMode: LiveVoiceHandoffConfig["interactionMode"],
      id = threadId,
    ) {
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make(`${changeId}:runtime`),
        threadId: id,
        runtimeMode,
      });
      yield* orchestrator.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make(`${changeId}:interaction`),
        threadId: id,
        interactionMode,
      });
    }),
    means,
    /** Has OpenAI choose this Stage change for every request, and say if the agent is needed. */
    decide: (choice: string, work: number) =>
      means(() => ({ viewport_action: choice, confidence: 0.95, work })),
    opened,
    failingOpens,
    /** Changes which account the pool ranks best. */
    setPoolBest: (instanceId: string) => {
      poolBest = instanceId;
    },
    starts,
    appended,
    addMessage,
    /** Adds another thread, in a project of that name. */
    addThread: Effect.fnUntraced(function* (title: string, project: string) {
      const id = ThreadId.make(`thread-${title}`);
      const inProject = ProjectId.make(`project-${project}`);
      const at = "2026-01-01T00:00:00.000Z";
      yield* Context.get(runtime, ProjectStore.ProjectStoreV2)
        .apply({
          sequence: 1,
          eventId: EventId.make(`project-${title}`),
          aggregateKind: "project",
          aggregateId: inProject,
          occurredAt: at,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId: inProject,
            title: project,
            workspaceRoot: `/work/${project}`,
            defaultModelSelection: null,
            scripts: [],
            createdAt: at,
            updatedAt: at,
          },
        })
        .pipe(Effect.orDie);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create-${title}`),
        threadId: id,
        projectId: inProject,
        title,
        modelSelection: handoffConfig("codex", "full-access").modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      return id;
    }),
    unloaded,
    drain: effectWorker.drain(),
    /** What is said on a thread without a run. */
    spokenOn: (id: ThreadId) =>
      Effect.map(orchestrator.getThreadProjection(id), ({ messages }) =>
        messages.filter(({ runId }) => runId === null).map(({ text }) => text),
      ),
    script,
    effectOutbox,
    sql,
    steered,
    steers,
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
        commandId: CommandId.make(`say:${text}`),
        threadId,
        messageId: liveVoiceMessageId("earlier-call", text.length),
        role: "user",
        text,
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
      attachments: ReadonlyArray<ChatAttachment> = [],
    ) {
      const afterSequence = yield* eventSink.latestSequence({ threadId });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`typed:${text}`),
        threadId,
        messageId: MessageId.make(`typed:${text}`),
        text,
        attachments,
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
    finishSubagent: Effect.fnUntraced(function* (
      eventId: string,
      result = "Looks good.",
      title = "Reviewer",
    ) {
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
              title,
              status: "completed",
              result,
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
    /** Says one whole turn on the call. */
    speak: Effect.fnUntraced(function* (
      role: "user" | "assistant",
      text: string,
      callOn = nativeThreadId,
    ) {
      const spoken = { type: "transcript", threadId: callOn, role, text } as const;
      yield* emit({ ...spoken, done: false });
      yield* emit({ ...spoken, done: true });
    }),
    /** The conversation as the thread shows it: who, what, and whether a run has it. */
    conversation: Effect.map(orchestrator.getThreadProjection(threadId), ({ turnItems }) =>
      turnItems
        .toSorted((left, right) => left.ordinal - right.ordinal)
        .flatMap((item) =>
          item.type === "user_message" || item.type === "assistant_message"
            ? [
                [
                  item.type === "user_message" ? "user" : "assistant",
                  item.text,
                  item.runId !== null,
                ],
              ]
            : [],
        ),
    ),
    /** Asks T3 for work by voice, in the order Codex reports it. */
    ask: Effect.fnUntraced(function* (
      handoffId: string,
      request: string,
      callOn = nativeThreadId,
      /** Codex can also finish the turn, and T3 save it, before it asks. */
      saved = false,
    ) {
      const spoken = { type: "transcript", threadId: callOn, role: "user", text: request } as const;
      yield* emit({ ...spoken, done: saved });
      yield* emit({
        type: "item",
        threadId: callOn,
        item: { type: "handoff_request", handoff_id: handoffId, input_transcript: request },
      });
      if (!saved) yield* emit({ ...spoken, done: true });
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

const makeHarness = makeHarnessWith({});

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
      calls: [
        {
          threadId,
          callId: first.callId,
          status: "active",
          providerInstanceId: ProviderInstanceId.make("codex"),
          handoffs: [],
        },
      ],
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
      calls: [
        {
          threadId,
          callId: started.callId,
          status: "active",
          providerInstanceId: ProviderInstanceId.make("codex"),
          handoffs: [],
        },
      ],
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
    const { service, speak, transcripts } = yield* makeHarness;
    yield* service.start({ ...attempt, offerSdp });
    yield* speak("user", "yes");
    yield* speak("user", "yes", "another-thread");
    yield* speak("assistant", "Anything else?");
    yield* TestClock.adjust("5 seconds");
    yield* speak("user", "yes");
    const rows = yield* transcripts.pipe(Stream.take(3), Stream.runCollect);
    assert.deepEqual(
      rows.map((row) => [row.type, "text" in row ? row.text : null]),
      [
        ["user_message", "yes"],
        ["assistant_message", "Anything else?"],
        ["user_message", "yes"],
      ],
    );
    assert.lengthOf(new Set(rows.map(({ id }) => id)), 3);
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
      handoffs.map(({ handoffId, phase, text, done }) => [handoffId, phase, text, done]),
      [
        ["handoff-1", "queued", "", false],
        ["handoff-1", "working", "", false],
        ["handoff-1", "done", "The tests pass.", true],
      ],
    );
    assert.equal(sent.length, 1);
    const queuedTiming = handoffs[0]?.timing;
    assert(queuedTiming !== undefined);
    const reconnected = yield* collect(service);
    assert.deepEqual(
      reconnected.snapshot.type === "snapshot" ? reconnected.snapshot.calls[0]?.handoffs : null,
      [
        {
          handoffId: "handoff-1",
          kind: "handoff",
          text: "The tests pass.",
          done: true,
          phase: "done",
          deliveredByServer: true,
          timing: { ...queuedTiming, speechAcknowledged: true },
        },
      ],
    );
  }).pipe(Effect.scoped),
);

// Codex 0.180 asks with only the tail of what was said, and sometimes asks twice.
it.effect("hands over all of what was said once, as the message that said it", () =>
  Effect.gen(function* () {
    const { service, emit, ask, speak, sent, conversation } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    const tail = (handoffId: string) =>
      emit({
        type: "item",
        threadId: nativeThreadId,
        item: { type: "handoff_request", handoff_id: handoffId, input_transcript: "live" },
      });
    yield* speak("user", " Do the logs show that I changed the model to live");
    yield* tail("handoff-1");
    yield* tail("handoff-2");
    assert.deepEqual([yield* handoffResult(events), yield* handoffResult(events)].toSorted(), [
      "",
      "The tests pass.",
    ]);
    // One request, then the reply the thread already shows, in the call's own words.
    yield* speak("assistant", " The tests pass.");
    yield* TestClock.adjust("5 seconds");
    yield* ask("handoff-3", "Now lint");
    yield* handoffResult(events);
    assert.deepEqual(
      sent.map(({ message }) => message.text.replace(VOICE_HANDOFF_CONTEXT, "")),
      ["Do the logs show that I changed the model to live", "Now lint"],
    );
    assert.deepEqual(yield* conversation, [
      ["user", "Do the logs show that I changed the model to live", true],
      ["assistant", "The tests pass.", true],
      ["user", "Now lint", true],
      ["assistant", "The tests pass.", true],
    ]);
  }).pipe(Effect.scoped),
);

it.effect("a request the next call hands over again moves the row the last call left", () =>
  Effect.gen(function* () {
    const { service, emit, say, conversation } = yield* makeHarness;
    yield* say("Why is it slow");
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    yield* emit({
      type: "item",
      threadId: nativeThreadId,
      item: {
        type: "handoff_request",
        handoff_id: "handoff-1",
        input_transcript: "Why is it slow",
      },
    });
    yield* handoffResult(events);
    assert.deepEqual(yield* conversation, [
      ["user", "Why is it slow", true],
      ["assistant", "The tests pass.", true],
    ]);
  }).pipe(Effect.scoped),
);

it.effect("saves what was still being said when the call ended", () =>
  Effect.gen(function* () {
    const { service, emit, conversation } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    yield* emit({
      type: "transcript",
      threadId: nativeThreadId,
      role: "user",
      text: " One more thing",
      done: false,
    });
    yield* takeUntil(events, (event) => event.type === "transcript");
    yield* service.stop(attempt);
    assert.deepEqual(yield* conversation, [["user", "One more thing", false]]);
  }).pipe(Effect.scoped),
);

it.effect("saves a request the call replied to before Codex finished it", () =>
  Effect.gen(function* () {
    const { service, emit, conversation } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    const hear = (role: "user" | "assistant", text: string, done: boolean) =>
      emit({ type: "transcript", threadId: nativeThreadId, role, text, done });
    yield* hear("user", " Delete the old branch.", false);
    yield* hear("assistant", " It has work that is not merged.", true);
    yield* hear("user", " Run the tests", false);
    const saved = yield* takeUntil(
      events,
      (event) => event.type === "transcript" && event.role === "user" && event.done,
    );
    assert.include(saved.at(-1), { text: "Delete the old branch." });
    yield* service.stop(attempt);
    assert.deepEqual(yield* conversation, [
      ["assistant", "It has work that is not merged.", false],
      ["user", "Delete the old branch.", false],
      ["user", "Run the tests", false],
    ]);
  }).pipe(Effect.scoped),
);

// A locked phone suspends the client, so nothing it does can be needed for the call to answer.
it.effect("speaks a handoff's result with no client listening", () =>
  Effect.gen(function* () {
    const { service, ask, appended } = yield* makeHarness;
    yield* service.start({ ...attempt, offerSdp });
    yield* ask("handoff-1", "Run the tests");
    assert.deepEqual(yield* Queue.take(appended), {
      lane: "speech",
      text: "About the user's request “Run the tests”: The tests pass.",
    });
  }).pipe(Effect.scoped),
);

/** Everything a provider was asked, without the note about speaking the answer. */
const promptsOf = (sent: ReadonlyArray<ProviderAdapter.ProviderAdapterTurnInput>) =>
  sent.map(({ message }) => message.text.replace(VOICE_HANDOFF_CONTEXT, ""));

it.effect("gives the agent what was said on the call that it has not been given, once", () =>
  Effect.gen(function* () {
    const { service, addThread, ask, speak, sent, conversation, orchestrator } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    // A recorded call: the thread's name was said, and Codex then handed over only this.
    yield* speak("user", " Alright, back to stage verification V8");
    yield* speak("assistant", " Sure, one moment, you're back in the verification chat.");
    yield* ask("on-core", "Switch threads", nativeThreadId, true);
    yield* handoffResult(events);
    const [first] = promptsOf(sent);
    assert.match(first!, /^\[Recent voice context: .*asks for nothing by itself\.\]\n/);
    assert.include(first, "\nUser: Alright, back to stage verification V8\n");
    assert.include(first, "\nVoice: Sure, one moment, you're back in the verification chat.\n");
    assert.match(first!, /\nSwitch threads$/);
    assert.isTrue(sent[0]!.message.text.endsWith(VOICE_HANDOFF_CONTEXT));
    // The thread shows, and is named after, only what the user asked.
    assert.deepInclude(yield* conversation, ["user", "Switch threads", true]);
    const { messages, thread } = yield* orchestrator.getThreadProjection(threadId);
    for (const text of [thread.title, ...messages.map((message) => message.text)])
      assert.notInclude(text, "Recent voice context");

    // It has all of that now. What was said here is news to another thread's agent.
    yield* ask("again", "We're still not back", nativeThreadId, true);
    yield* handoffResult(events);
    assert.equal(promptsOf(sent)[1], "We're still not back");
    const { callId } = yield* Effect.map(collect(service), ({ snapshot }) =>
      snapshot.type === "snapshot" ? snapshot.calls[0]! : assert.fail(),
    );
    const markets = yield* addThread("Markets RS", "markets-rs");
    yield* service.switchThread({ threadId, callId, toThreadId: markets });
    yield* ask("on-markets", "Do the same here", nativeThreadId, true);
    yield* handoffResult(events);
    assert.include(promptsOf(sent)[2], "\nUser: We're still not back\n");
  }).pipe(Effect.scoped),
);

it.effect("a request that steers a running turn carries what was said before it too", () =>
  Effect.gen(function* () {
    const { service, ask, speak, steered, steers, type, holdTurns } = yield* makeHarness;
    yield* service.start({ ...attempt, offerSdp });
    const release = yield* holdTurns;
    yield* type("Run the tests", "running");
    yield* speak("user", "The one about fees");
    yield* speak("assistant", "The fee table, got it.");
    yield* ask("steer", "Only that one", nativeThreadId, true);
    yield* Queue.take(steered);
    assert.include(steers[0]?.message.text, "User: The one about fees\nVoice: The fee table");
    assert.include(steers[0]?.message.text, `\nOnly that one${VOICE_HANDOFF_CONTEXT}`);
    yield* release;
  }).pipe(Effect.scoped),
);

const contextIn = (prompt: string | undefined) =>
  Array.from((prompt ?? "").matchAll(/^(?:User|Voice): (.*)$/gm), ([, said]) => said);

it.effect("requests that overlap share what was said, and none gets what came after it", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    const { service, addThread, ask, speak, script, sent } = harness;
    const markets = yield* addThread("Markets RS", "markets-rs");
    const { events } = yield* collect(service);
    const { callId } = yield* service.start({ ...attempt, offerSdp });
    const waiting = yield* Queue.unbounded<void>();
    const gate = yield* Deferred.make<void>();
    script.beforeDispatch = Queue.offer(waiting, undefined).pipe(
      Effect.andThen(Deferred.await(gate)),
    );
    yield* speak("assistant", "The fee table is wrong.");
    yield* ask("first", "Fix that", nativeThreadId, true);
    yield* Queue.take(waiting);
    yield* ask("second", "And run the tests", nativeThreadId, true);
    yield* Queue.take(waiting);
    yield* service.switchThread({ threadId, callId, toThreadId: markets });
    yield* speak("assistant", "Only for the markets thread.");
    yield* Deferred.succeed(gate, undefined);
    const results = new Set<string>();
    yield* takeUntil(events, (event) => {
      if (event.type === "handoff" && event.done) results.add(event.handoffId);
      return results.size === 2;
    });
    const all = [
      ...sent.map(({ message }) => message.text),
      ...harness.steers.map(({ message }) => message.text),
    ];
    assert.deepEqual(all.flatMap(contextIn), ["The fee table is wrong."]);
  }).pipe(Effect.scoped),
);

it.effect("a request that never reached the agent leaves what was said to the next one", () =>
  Effect.gen(function* () {
    const { service, ask, speak, script, sent } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    yield* speak("assistant", "The fee table is wrong.");
    script.beforeDispatch = Effect.die("lost");
    yield* ask("lost", "Fix that", nativeThreadId, true);
    yield* handoffResult(events);
    script.beforeDispatch = Effect.void;
    yield* ask("next", "Did you fix it", nativeThreadId, true);
    yield* handoffResult(events);
    assert.deepEqual(contextIn(sent[0]?.message.text), ["The fee table is wrong.", "Fix that"]);
  }).pipe(Effect.scoped),
);

it.effect("a request that fails leaves its part of a long row, whoever has the rest", () =>
  Effect.gen(function* () {
    const { service, ask, decide, openai, speak, script, sent } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    // The first one waits for its route, while the second one gets there.
    yield* decide("none", 1);
    const { reply } = openai;
    const asked = yield* Deferred.make<void>();
    const route = yield* Deferred.make<void>();
    openai.reply = (request) => {
      openai.reply = reply;
      return Deferred.succeed(asked, undefined).pipe(
        Effect.andThen(Deferred.await(route)),
        Effect.andThen(reply(request)),
      );
    };
    const long = `Start ${"and on ".repeat(83)}end.`;
    assert.isAbove(long.length, 580);
    yield* speak("assistant", long);
    yield* ask("first", "What was that", nativeThreadId, true);
    yield* Deferred.await(asked);
    yield* ask("second", "And the rest", nativeThreadId, true);
    yield* handoffResult(events);
    script.beforeDispatch = Effect.die("lost");
    yield* Deferred.succeed(route, undefined);
    yield* handoffResult(events);
    script.beforeDispatch = Effect.void;
    yield* ask("third", "Say it again", nativeThreadId, true);
    yield* handoffResult(events);
    const [second, third] = sent.map(({ message }) => contextIn(message.text));
    assert.lengthOf(second!, 1);
    assert.match(second![0]!, /^….*end\.$/);
    assert.match(third![0]!, /^Start .*…$/);
    assert.equal(
      `${third![0]!.slice(0, -1)}${second![0]!.slice(1)}`.replace(/\s+/g, ""),
      long.replace(/\s+/g, ""),
    );
    // What the lost request asked was never given either. What the second one asked was.
    assert.deepEqual(third!.slice(1), ["What was that"]);
  }).pipe(Effect.scoped),
);

it.effect("counts as given only the words a prompt really had", () =>
  Effect.gen(function* () {
    const { service, ask, emit, speak, sent } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    const asks = Effect.fnUntraced(function* (handoffId: string, words: string) {
      yield* TestClock.adjust("10 seconds");
      yield* ask(handoffId, words, nativeThreadId, true);
      yield* handoffResult(events);
      return contextIn(sent.at(-1)?.message.text);
    });
    // A command takes nothing in front of it, so what was said waits.
    yield* speak("assistant", "The fee table is wrong. It");
    assert.deepEqual(yield* asks("command", "/compact"), []);
    assert.deepEqual(yield* asks("first", "Fix that"), ["The fee table is wrong. It"]);

    // More of a row comes later, and only that is new.
    const says = (text: string, done: boolean) =>
      emit({ type: "transcript", threadId: nativeThreadId, role: "assistant", text, done });
    yield* TestClock.adjust("10 seconds");
    yield* speak("assistant", "One more. The venue");
    assert.deepEqual(yield* asks("cut", "Go on"), ["One more. The venue"]);

    // What is too long for one request goes on in the next.
    yield* TestClock.adjust("10 seconds");
    const long = `Start ${"and on ".repeat(80)}end.`;
    yield* says(long, true);
    const [head] = yield* asks("head", "What was that");
    assert.match(head!, /^Start .*…$/);
    const [tail] = yield* asks("tail", "And the rest");
    assert.match(tail!, /^….*end\.$/);
    assert.equal(
      `${head!.slice(0, -1)}${tail!.slice(1)}`.replace(/\s+/g, ""),
      long.replace(/\s+/g, ""),
    );
    assert.deepEqual(yield* asks("none", "Thanks for that"), []);
  }).pipe(Effect.scoped),
);

it.effect("keeps what it adds to a request short, with the latest words", () =>
  Effect.gen(function* () {
    const { service, ask, speak, sent } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    for (let index = 0; index < 9; index += 1) {
      yield* TestClock.adjust("10 seconds");
      yield* speak("assistant", `Point ${index}. ${"It goes on and on 🚀 ".repeat(40)}`);
    }
    yield* TestClock.adjust("10 seconds");
    yield* ask("next", "Explain that", nativeThreadId, true);
    yield* handoffResult(events);
    const [prompt] = promptsOf(sent);
    const points = Array.from(prompt!.matchAll(/^Voice: Point (\d)/gm), ([, index]) => index);
    assert.equal(points.at(-1), "8");
    assert.isAtLeast(points.length, 2);
    assert.isAtMost(prompt!.length, 1_600);
    assert.isTrue(prompt!.isWellFormed());
  }).pipe(Effect.scoped),
);

it.effect(
  "a click asks for what the user has just said in vain, and for nothing without that",
  () =>
    Effect.gen(function* () {
      const { service, emit, speak, sent } = yield* makeHarness;
      const { events } = yield* collect(service);
      yield* service.start({ ...attempt, offerSdp });
      const click = (handoffId: string) =>
        emit({
          type: "item",
          threadId: nativeThreadId,
          item: { type: "handoff_request", handoff_id: handoffId, input_transcript: "[click" },
        });
      yield* click("nothing");
      assert.equal(yield* handoffResult(events), "");
      yield* speak("user", "Pull that up the pane");
      yield* TestClock.adjust("10 seconds");
      yield* click("pull");
      assert.equal(yield* handoffResult(events), "The tests pass.");
      assert.deepEqual(promptsOf(sent), ["Pull that up the pane"]);
    }).pipe(Effect.scoped),
);

it.effect("moves to a thread that OpenAI picks, and back, and leaves the rest to its agent", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    const { service, addThread, appended, ask, means, openai, orchestrator, sent } = harness;
    const markets = yield* addThread("Markets RS", "markets-rs");
    yield* TestClock.adjust("1 second");
    yield* addThread("Fix the fee table", "markets-rs");
    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("settle-old-markets"),
      threadId: yield* addThread("Markets RS demo", "markets-rs"),
    });
    const { events } = yield* collect(service);
    const mixed = "Switch to Markets RS and check the fees";
    yield* means((said) =>
      said === mixed ? { thread: "Markets RS", work: 1 } : { thread: "previous", confidence: 0.7 },
    );
    const { callId } = yield* service.start({ ...attempt, offerSdp });
    yield* harness.speak("user", "Good morning");
    yield* harness.speak("assistant", "Good morning.");
    const asks = Effect.fnUntraced(function* (handoffId: string, words: string) {
      yield* ask(handoffId, words, nativeThreadId, true);
      return yield* takeUntil(
        events,
        (event) => event.type === "handoff" && event.handoffId === handoffId && event.done,
      );
    });
    const there = yield* asks("there", mixed);
    // The thread that the call is on is only one to stay on.
    assert.deepEqual(openai.threads, [
      'Stay on this thread: "Voice call"',
      '"Fix the fee table" (most recent in markets-rs)',
      '"Markets RS" (in markets-rs)',
    ]);
    assert.deepInclude(there.find(switchedTo(markets)), { callId, fromThreadId: threadId });
    assert.deepInclude(there.at(-1), { text: "The tests pass.", threadId: markets });
    const done = "You're now on Markets RS.";
    const speech = (yield* Queue.clear(appended)).filter(({ lane }) => lane === "speech");
    assert.deepEqual(
      speech.map(({ text }) => text),
      [done, `About the user's request “${mixed}”: The tests pass.`],
    );
    assert.lengthOf(sent, 1);
    assert.equal(sent[0]!.threadId, markets);
    // All that was said, with what of it is done, and what that thread has not heard yet.
    for (const part of [mixed, done, "Good morning"]) assert.include(sent[0]!.message.text, part);
    assert.lengthOf(sent[0]!.message.text.split(mixed), 2);
    assert.deepEqual(yield* harness.spokenOn(threadId), ["Good morning", "Good morning.", mixed]);
    assert.deepEqual(yield* harness.spokenOn(markets), []);

    const back = yield* asks("back", "Alright, switch back");
    assert.include(openai.threads, 'Stay on this thread: "Markets RS" (most recent in markets-rs)');
    assert.include(openai.threads, '"Fix the fee table" (in markets-rs)');
    assert.include(openai.threads.join(), 'the thread this call was on before: "Voice call"');
    assert.deepInclude(back.find(switchedTo(threadId)), { callId, fromThreadId: markets });
    const last = back.at(-1);
    assert.deepInclude(last, { text: "You're now on Voice call." });
    assert.equal(last?.type === "handoff" && last.timing?.switchedThreadId, threadId);

    // A thread that is gone is no place to go back to, so the agent hears what the user wants.
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive"),
      threadId: markets,
    });
    yield* asks("gone", "Switch back");
    assert.lengthOf(sent, 2);
    assert.deepEqual(callsIn((yield* collect(service)).snapshot), [[threadId, callId]]);
  }).pipe(Effect.scoped),
);

it.effect("says why it can't move, and sends no work that was meant for the other thread", () =>
  Effect.gen(function* () {
    const { service, addThread, appended, ask, means, sent } = yield* makeHarness;
    const markets = yield* addThread("Markets RS", "markets-rs");
    yield* means(() => ({ thread: "Markets RS", work: 1 }));
    yield* service.start({ ...secondAttempt, threadId: markets, offerSdp });
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    yield* Queue.clear(appended);
    // Another device is on a call there, so this one stays.
    const refusal = "That thread has a call of its own. End that one first.";
    yield* ask("switch", "Switch to Markets RS and check the fees", nativeThreadId, true);
    assert.equal(yield* handoffResult(events), refusal);
    assert.equal((yield* Queue.take(appended)).text, refusal);
    assert.lengthOf(sent, 0);
  }).pipe(Effect.scoped),
);

it.effect("never says where the call was once a newer request has moved it on", () =>
  Effect.gen(function* () {
    const { service, realtime, addThread, appended, ask, means, script, sent } = yield* makeHarness;
    const markets = yield* addThread("Markets RS", "markets-rs");
    yield* means(() => ({ thread: "Markets RS" }));
    const venues = yield* addThread("Compare venues", "markets-rs");
    const { events } = yield* collect(service);
    const { callId } = yield* service.start({ ...attempt, offerSdp });
    const telling = yield* Deferred.make<void>();
    const told = yield* Deferred.make<void>();
    const append = realtime.appendText!;
    realtime.appendText = (input) =>
      Deferred.succeed(telling, undefined).pipe(
        Effect.andThen(Deferred.await(told)),
        Effect.andThen(append(input)),
      );
    yield* ask("first", "Switch to Markets RS", nativeThreadId, true);
    yield* Deferred.await(telling);
    // The next move waits for the call to have been told of this one, ahead of its confirmation.
    const read = yield* Deferred.make<void>();
    script.afterHistoryRead = Deferred.succeed(read, undefined);
    const next = yield* service
      .switchThread({ threadId, callId, toThreadId: venues })
      .pipe(Effect.forkScoped);
    yield* Deferred.await(read);
    yield* Effect.forEach(Array.from({ length: 200 }), () => Effect.yieldNow, { discard: true });
    yield* Deferred.succeed(told, undefined);
    assert.equal((yield* Fiber.join(next)).status, "switched");
    const updates = yield* takeUntil(events, (event) => event.type === "handoff" && event.done);
    assert.isDefined(updates.find(switchedTo(markets)));
    assert.deepInclude(updates.at(-1), { text: "", threadId: venues });
    assert.deepEqual(
      (yield* Queue.clear(appended)).filter(({ lane }) => lane === "speech"),
      [],
    );
    // The agent does not get it either, which would move the call back.
    assert.lengthOf(sent, 0);
  }).pipe(Effect.scoped),
);

it.effect("a call that rejoins still knows which thread it was on before", () =>
  Effect.gen(function* () {
    const { service, addThread, emit } = yield* makeHarness;
    const markets = yield* addThread("Markets RS", "markets-rs");
    const { events } = yield* collect(service);
    const first = yield* service.start({ ...attempt, offerSdp });
    yield* service.switchThread({ threadId, callId: first.callId, toThreadId: markets });
    yield* emit({ type: "closed", threadId: nativeThreadId, reason: "transport_closed" });
    yield* takeUntil(events, (event) => event.type === "status" && event.status === "closed");
    const { callId } = yield* service.start({
      ...secondAttempt,
      offerSdp,
      rejoinOf: first.callId,
    });
    assert.deepInclude(yield* service.switchThread({ threadId: markets, callId }), {
      status: "switched",
      thread: { threadId, title: "Voice call", project: null },
    });
  }).pipe(Effect.scoped),
);

it.effect("tells the client which Stage revisions a request's turn made, to time their paint", () =>
  Effect.gen(function* () {
    const { service, stage, ask, holdTurns } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* stage.show(threadId, { kind: "diff" });
    const release = yield* holdTurns;
    yield* service.start({ ...attempt, offerSdp });
    yield* ask("walk", "Walk me through it");
    yield* takeUntil(events, (event) => event.type === "handoff" && event.phase === "working");
    const measured = (handoff: LiveVoiceEvent | undefined) =>
      handoff?.type === "handoff"
        ? [handoff.phase, handoff.timing?.stageThreadId, handoff.timing?.stageRevision]
        : [];
    const shown = yield* stage.show(threadId, { kind: "html", artifactId: "p1", pane: "new" });
    const updates = yield* takeUntil(events, (event) => event.type === "handoff");
    assert.deepEqual(measured(updates.at(-1)), ["working", threadId, shown.revision]);
    yield* release;
    const done = yield* takeUntil(events, (event) => event.type === "handoff" && event.done);
    assert.deepEqual(measured(done.at(-1)), ["done", threadId, shown.revision]);
  }).pipe(Effect.scoped),
);

it.effect("logs a voice that loops, and what the client counted, without a word of it", () =>
  Effect.gen(function* () {
    const logged: Array<readonly [unknown, unknown]> = [];
    const logging = Logger.layer([
      Logger.make(({ message }) => {
        if (Array.isArray(message)) logged.push([message[0], message[1]]);
      }),
    ]);
    const { service, emit } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp }).pipe(Effect.provide(logging));
    const says = (text: string) =>
      emit({ type: "transcript", threadId: nativeThreadId, role: "assistant", text, done: false });
    yield* says("The secret plan is");
    for (let index = 0; index < 9; index += 1) yield* says(" uh");
    yield* takeUntil(events, (event) => event.type === "transcript" && event.text === " uh");
    yield* service
      .reportTiming({
        attemptId,
        media: {
          events: {
            "session.started": 1,
            "output_audio.playback.started": 2,
            "delegation.created": 1,
            "response.secret.delta": 2,
            unknown: 3,
          },
          bargeIns: 2,
        },
      })
      .pipe(Effect.provide(logging));
    const clientCrash = {
      id: secondAttemptId,
      occurredAt: "2026-12-28T10:00:00.000Z",
      source: "android_native" as const,
      androidSdk: 36,
      deviceModel: "Pixel 9",
      exceptionClass: "java.lang.SecurityException",
      frames: ["expo.modules.t3livevoice.LiveVoiceAudio.route(LiveVoiceAudio.kt:80)"],
    };
    const report = { attemptId: secondAttemptId, clientCrash };
    const logs = yield* service.reportTiming(report).pipe(Effect.provide(logging));
    assert.deepEqual(logs, { loggedCrashId: secondAttemptId });
    assert.isUndefined(yield* service.reportTiming({ attemptId, listening: "live" }));
    yield* service.stop(attempt).pipe(Effect.provide(logging));
    const find = (name: string) => logged.filter(([logName]) => logName === name).map(([, x]) => x);
    assert.lengthOf(find("live_voice.speech.anomaly"), 1);
    assert.deepInclude(find("live_voice.speech.anomaly")[0], { kind: "loop", attemptId });
    assert.deepInclude(find("live_voice.call.speech")[0], { loops: 1, turns: 1, dropped: false });
    assert.deepEqual(find("live_voice.client.crash"), [clientCrash]);
    assert.deepEqual(find("live_voice.media.diagnostics"), [
      {
        attemptId,
        events: {
          "session.started": 1,
          "output_audio.playback.started": 2,
          "delegation.created": 1,
          unknown: 5,
        },
        bargeIns: 2,
      },
    ]);
    assert.notMatch(JSON.stringify(logged), /secret| uh/);
  }).pipe(Effect.scoped),
);

it.effect("a request that only moves the Stage does so at once and never becomes a turn", () =>
  Effect.gen(function* () {
    const { service, stage, decide, ask, appended, conversation, orchestrator, openai, emit } =
      yield* makeHarness;
    yield* stage.show(threadId, { kind: "diff" });
    yield* decide("layout_stage", 0.1);
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    // Permissions are for turns, and this starts none.
    yield* service.configure({ threadId, handoffConfig: handoffConfig("codex", "full-access") });
    yield* ask("handoff-1", "Maximize the code");
    assert.equal(yield* handoffResult(events), "The diff fills the screen now.");
    assert.equal((yield* stage.get(threadId)).layout, "stage");
    assert.deepEqual(yield* Queue.take(appended), {
      lane: "speech",
      text: "About the user's request “Maximize the code”: The diff fills the screen now.",
    });
    assert.deepEqual(yield* conversation, [["user", "Maximize the code", false]]);
    const { runs, thread } = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual([runs, thread.runtimeMode], [[], "approval-required"]);

    // Codex took the words, but a call that drops now may not have played them. The next one says
    // them, as it does with any result, and moves nothing.
    const drop = emit({
      type: "closed",
      threadId: nativeThreadId,
      reason: "transport_closed",
    }).pipe(
      Effect.andThen(
        takeUntil(events, (event) => event.type === "status" && event.status === "closed"),
      ),
    );
    yield* stage.setLayout(threadId, { layout: "split" });
    yield* drop;
    yield* service.start({ ...secondAttempt, offerSdp });
    assert.include(
      (yield* Queue.take(appended)).text,
      "“Maximize the code”: The diff fills the screen now.",
    );
    yield* handoffResult(events);
    assert.equal((yield* stage.get(threadId)).layout, "split");
    assert.equal(openai.asked, 1);

    // Long since played.
    yield* TestClock.adjust("2 minutes");
    yield* drop;
    yield* service.start({ ...attempt, offerSdp });
    yield* ask("handoff-2", "Maximize it again");
    assert.include((yield* Queue.take(appended)).text, "“Maximize it again”");
    assert.equal(openai.asked, 2);
  }).pipe(Effect.scoped),
);

it.effect(
  "the next call confirms a Stage change that a drop cut off, without making it again",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      const { service, stage, decide, ask, appended, conversation, orchestrator, openai, emit } =
        harness;
      const { realtime } = harness;
      yield* stage.show(threadId, { kind: "diff" });
      yield* decide("layout_stage", 0.1);
      const { events } = yield* collect(service);
      yield* service.start({ ...attempt, offerSdp });
      // The call drops while Codex is still being given the words to say.
      const { appendSpeech } = realtime;
      const saying = yield* Deferred.make<void>();
      realtime.appendSpeech = () =>
        Deferred.succeed(saying, undefined).pipe(Effect.andThen(Effect.never));
      yield* ask("handoff-1", "Maximize the code");
      yield* Deferred.await(saying);
      assert.equal((yield* stage.get(threadId)).layout, "stage");
      yield* emit({ type: "closed", threadId: nativeThreadId, reason: "transport_closed" });
      yield* takeUntil(events, (event) => event.type === "status" && event.status === "closed");

      yield* stage.setLayout(threadId, { layout: "split" });
      realtime.appendSpeech = appendSpeech!;
      yield* service.start({ ...secondAttempt, offerSdp });
      assert.include(
        (yield* Queue.take(appended)).text,
        "“Maximize the code”: The diff fills the screen now.",
      );
      assert.equal((yield* stage.get(threadId)).layout, "split");
      assert.equal(openai.asked, 1);
      assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).runs, []);
      assert.deepEqual(yield* conversation, [["user", "Maximize the code", false]]);
    }).pipe(Effect.scoped),
);

it.effect("runs a call on the coding agent for calls until the user picks another", () =>
  Effect.gen(function* () {
    const { service, addThread, ask, orchestrator, sent, settings, speak } = yield* makeHarness;
    const markets = yield* addThread("Markets RS", "markets-rs");
    const forCalls = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-inkling" };
    yield* settings.updateSettings({ liveVoiceAgentModelSelection: forCalls });
    const old = handoffConfig("codex", "approval-required");
    const modelOn = (id: ThreadId) =>
      Effect.map(orchestrator.getThreadProjection(id), ({ thread }) => thread.modelSelection.model);
    const { events } = yield* collect(service);
    const { callId } = yield* service.start({ ...attempt, offerSdp, handoffConfig: old });
    // Codex answered, but nobody knows yet whether the client gets through.
    yield* takeUntil(events, (event) => event.type === "status" && event.status === "active");
    assert.equal(yield* modelOn(threadId), old.modelSelection.model);
    yield* speak("user", "Good morning");
    const told = yield* takeUntil(events, (event) => event.type === "status");
    assert.deepNestedInclude(told.at(-1), { "modelPick.selection": forCalls });
    assert.equal(yield* modelOn(threadId), forCalls.model);

    // A composer that does not show it yet takes nothing back.
    yield* service.configure({ threadId, handoffConfig: old });
    yield* ask("first", "Run the tests.");
    yield* handoffResult(events);
    assert.deepEqual(sent.at(-1)?.modelSelection, forCalls);

    yield* service.switchThread({ threadId, callId, toThreadId: markets });
    assert.equal(yield* modelOn(markets), old.modelSelection.model);
    yield* ask("second", "Check the fees.");
    yield* handoffResult(events);
    assert.deepEqual([sent.at(-1)?.threadId, sent.at(-1)?.modelSelection], [markets, forCalls]);

    yield* service.switchThread({ threadId: markets, callId, toThreadId: threadId });
    yield* service.configure({ threadId, handoffConfig: { ...old, modelSelection: forCalls } });
    yield* service.configure({ threadId, handoffConfig: old });
    yield* ask("third", "Check the linter.");
    yield* handoffResult(events);
    assert.deepEqual(sent.at(-1)?.modelSelection, old.modelSelection);
    yield* service.start({ ...secondAttempt, offerSdp, rejoinOf: callId, handoffConfig: old });
    assert.equal(yield* modelOn(threadId), old.modelSelection.model);
    yield* ask("fourth", "Check the docs.");
    yield* handoffResult(events);
    assert.deepEqual(sent.at(-1)?.modelSelection, old.modelSelection);
    yield* service.stop(secondAttempt);
    assert.equal(yield* modelOn(threadId), old.modelSelection.model);
  }).pipe(Effect.scoped),
);

it.effect("joins the turn at work before it brings the coding agent for calls", () =>
  Effect.gen(function* () {
    const { service, ask, holdTurns, sent, settings, steered, type } = yield* makeHarness;
    const forCalls = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-inkling" };
    const release = yield* holdTurns;
    yield* type("Run the tests", "running");
    yield* settings.updateSettings({ liveVoiceAgentModelSelection: forCalls });
    const { events } = yield* collect(service);
    const old = handoffConfig("codex", "approval-required");
    yield* service.start({ ...attempt, offerSdp, handoffConfig: old });
    yield* ask("during", "How is it going?");
    assert.equal(yield* Queue.take(steered), "How is it going?");
    yield* release;
    yield* handoffResult(events);
    yield* ask("after", "Then deploy it.");
    yield* handoffResult(events);
    assert.deepEqual(
      sent.map(({ modelSelection }) => modelSelection.model),
      [old.modelSelection.model, forCalls.model],
    );
  }).pipe(Effect.scoped),
);

it.effect("uses the mobile composer's provider pick at call start", () =>
  Effect.gen(function* () {
    const { service, ask, sent } = yield* makeHarness;
    const picked = handoffConfig("claude", "approval-required");
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp, handoffConfig: picked });
    yield* ask("mobile-handoff", "Run the tests.");
    yield* handoffResult(events);
    assert.deepEqual(sent.at(-1)?.modelSelection, picked.modelSelection);
  }).pipe(Effect.scoped),
);

it.effect("tells Codex Live about exhausted quota without reading the raw provider error", () =>
  Effect.gen(function* () {
    const { service, ask, appended, script } = yield* makeHarness;
    const { events } = yield* collect(service);
    const request = "Check the build.";
    script.endings.set(request, "failed");
    script.replies.set(request, []);
    script.failures.set(request, {
      class: "provider_error",
      code: "insufficient_quota",
      retryable: false,
      message: "Private gateway diagnostic.",
    });
    yield* service.start({ ...attempt, offerSdp });
    yield* ask("limited-work", request);
    const notice = "The model hit its rate limit. Choose another one to keep going.";
    assert.equal(yield* handoffResult(events), notice);
    const said = (yield* Queue.take(appended)).text;
    assert.include(said, notice);
    assert.notInclude(said, "Private gateway diagnostic.");
  }).pipe(Effect.scoped),
);

it.effect("names the source of a rate-limited Codex Live request after the call moves", () =>
  Effect.gen(function* () {
    const { service, ask, addThread, appended, holdTurns, script } = yield* makeHarness;
    const markets = yield* addThread("Markets RS", "Trading");
    const release = yield* holdTurns;
    const work = "Check the build.";
    script.replies.set(work, []);
    script.endings.set(work, "failed");
    script.failures.set(work, {
      class: "usage_limit",
      code: null,
      retryable: false,
      message: "Allowance depleted.",
    });
    const { events } = yield* collect(service);
    const { callId } = yield* service.start({ ...attempt, offerSdp });
    yield* ask("limited-work", work);
    yield* takeUntil(events, (event) => event.type === "handoff" && event.phase === "working");
    yield* service.switchThread({ threadId, callId, toThreadId: markets });
    yield* Queue.clear(appended);
    yield* release;
    const notice = "The model hit its rate limit. Choose another one to keep going.";
    assert.equal(yield* handoffResult(events), notice);
    const said = (yield* Queue.take(appended)).text;
    assert.include(said, "From the other thread “Voice call”");
    assert.include(said, notice);
  }).pipe(Effect.scoped),
);

it.effect("stays quiet when the thread already has automatic quota recovery armed", () =>
  Effect.gen(function* () {
    const { service, ask, appended, script, sent, orchestrator } = yield* makeHarness;
    const { events } = yield* collect(service);
    const request = "Check the build.";
    const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 2 }));
    script.endings.set(request, "failed");
    script.replies.set(request, []);
    script.failures.set(request, {
      class: "usage_limit",
      code: null,
      retryable: false,
      message: "Allowance depleted.",
      resetAt,
    });
    script.beforeReadFailure = Effect.suspend(() =>
      orchestrator
        .dispatch({
          type: "thread.metadata.update",
          threadId,
          commandId: CommandId.make("armed-recovery"),
          limitRecovery: { runId: sent[0]!.runId, autoResume: true, resetAt },
        })
        .pipe(Effect.asVoid),
    );
    yield* service.start({ ...attempt, offerSdp });
    yield* ask("recovering-work", request);
    assert.equal(yield* handoffResult(events), "");
    assert.equal(Queue.sizeUnsafe(appended), 0);
  }).pipe(Effect.scoped),
);

const handoffLogger = () => {
  const logged: Array<unknown> = [];
  const logging = Logger.layer([
    Logger.make(({ message }) => {
      if (
        Array.isArray(message) &&
        (message[0] === "live_voice.handoff.routed" ||
          message[0] === "live_voice.handoff.completed")
      )
        logged.push(message);
    }),
  ]);
  return { logged, logging };
};

it.effect.each([
  { call: "stays on its thread", moves: false },
  { call: "moves meanwhile", moves: true },
])("correlates a client timing report to the completed handoff log of a call that $call", (on) =>
  Effect.gen(function* () {
    const logs = yield* Queue.unbounded<unknown>();
    const logging = Logger.layer([
      Logger.make(({ message }) => {
        if (Array.isArray(message) && message[0] === "live_voice.handoff.telemetry")
          Queue.offerUnsafe(logs, message[1]);
      }),
    ]);
    const { service, stage, decide, ask, openai, addThread } = yield* makeHarness.pipe(
      Effect.provide(logging),
    );
    const { events } = yield* collect(service);
    yield* stage.show(threadId, {
      kind: "diagram",
      title: "Flow",
      source: "flowchart LR\n A --> B",
    });
    yield* stage.setLayout(threadId, { scale: 1.5, sidebarRequest: { visible: false } });
    yield* decide("layout_stage", 0.1);
    const resumeDecision = yield* Deferred.make<void>();
    const { reply } = openai;
    openai.reply = (request) => Deferred.await(resumeDecision).pipe(Effect.andThen(reply(request)));
    const { callId } = yield* service.start({ ...attempt, offerSdp }).pipe(Effect.provide(logging));
    yield* ask("handoff-telemetry", "Maximize the private Stage");
    const handoff = (yield* takeUntil(events, (event) => event.type === "handoff")).at(-1);
    assert(handoff?.type === "handoff" && handoff.timing !== undefined);
    const { handoffId } = handoff.timing;
    if (on.moves) {
      const toThreadId = yield* addThread("Markets RS", "markets-rs");
      yield* service.switchThread({ threadId, callId, toThreadId });
    }
    yield* service.reportTiming({ handoffId, attemptId, speechEndToHandoffMs: 52 });
    yield* Deferred.succeed(resumeDecision, undefined);
    const revisions = yield* takeUntil(events, (event) => event.type === "handoff" && event.done);
    const done = revisions.at(-1);
    assert(done?.type === "handoff");
    assert.equal(done.timing?.handoffId, handoffId);
    const snapshot = yield* stage.get(threadId);
    assert.equal(done.timing?.stageRevision, snapshot.revision);
    assert.equal(done.timing?.stageThreadId, threadId);
    assert.isTrue(done.timing?.speechAcknowledged);
    assert.equal(snapshot.panes[0]?.activeItemId, "diagram:Flow");
    assert.equal(snapshot.scale, 1.5);
    assert.isFalse(snapshot.sidebarRequest?.visible);
    const payload = JSON.stringify(yield* Queue.take(logs));
    assert.include(payload, handoffId);
    assert.include(payload, '"speechEndToHandoffMs":52');
    assert.notInclude(payload, "Maximize the private Stage");
    yield* service.reportTiming({ handoffId, attemptId, stagePaintMs: 40 });
    yield* TestClock.adjust("5 seconds");
    const paint = yield* Queue.take(logs);
    assert.include(paint, { handoffId, stagePaintMs: 40, phase: "client_update" });
  }).pipe(Effect.scoped),
);

it.effect.each(["timeout", "error", "closed", "failed"] as const)(
  "logs handoff routing when dispatch or delivery ends with %s",
  (status) =>
    Effect.gen(function* () {
      const { service, ask, script, holdTurns } = yield* makeHarness;
      const { events } = yield* collect(service);
      const { logged, logging } = handoffLogger();
      const dispatching = yield* Deferred.make<void>();
      if (status === "closed")
        script.beforeDispatch = Deferred.succeed(dispatching, undefined).pipe(
          Effect.andThen(Effect.never),
        );
      if (status === "error") script.beforeDispatch = Effect.die("private error");
      if (status === "failed") script.endings.set("private prompt", "failed");
      const release = status === "timeout" ? yield* holdTurns : Effect.void;
      yield* service.start({ ...attempt, offerSdp }).pipe(Effect.provide(logging));
      yield* ask("handoff-1", "private prompt");
      if (status === "closed") {
        yield* Deferred.await(dispatching);
        yield* service.stop(attempt);
      } else {
        if (status === "timeout") {
          yield* takeUntil(events, (e) => e.type === "handoff" && e.phase === "working");
          yield* TestClock.adjust("31 minutes");
        }
        yield* handoffResult(events);
      }
      yield* release;
      assert.deepEqual(
        logged.map((row) => (Array.isArray(row) ? row[0] : null)),
        status === "closed"
          ? ["live_voice.handoff.routed"]
          : ["live_voice.handoff.routed", "live_voice.handoff.completed"],
      );
      const serialized = JSON.stringify(logged);
      assert.notInclude(serialized, "private");
      assert.notInclude(serialized, "handoffToDecisionsMs");
      if (status !== "closed") assert.include(serialized, `"status":"${status}"`);
    }).pipe(Effect.scoped),
);

it.effect("a request that also needs the agent moves the Stage once and shows the agent", () =>
  Effect.gen(function* () {
    const { service, stage, decide, ask, appended, sent, holdTurns, emit, openai, eventSink } =
      yield* makeHarness;
    const { events } = yield* collect(service);
    yield* stage.show(threadId, { kind: "diff" });
    yield* stage.show(threadId, { kind: "html", artifactId: "p1", title: "Plan", pane: "new" });
    yield* decide("focus_pane_1", 0.25);
    const { logged, logging } = handoffLogger();
    yield* service.start({ ...attempt, offerSdp }).pipe(Effect.provide(logging));
    const release = yield* holdTurns;
    yield* ask("handoff-1", "Go to the diff and run the tests");
    const firstHandoff = (yield* takeUntil(events, (event) => event.type === "handoff")).at(-1);
    assert(firstHandoff?.type === "handoff" && firstHandoff.timing !== undefined);
    const telemetryHandoffId = firstHandoff.timing.handoffId;
    yield* eventSink.stream({ threadId, eventType: "provider-turn.updated" }).pipe(
      Stream.takeUntil(
        ({ event }) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
      Stream.runDrain,
    );
    assert.equal((yield* stage.get(threadId)).activePane, 1);

    // The user goes back, then the call drops. The next one owes the result, not the move.
    yield* stage.setLayout(threadId, { activePane: 2 });
    yield* emit({ type: "closed", threadId: nativeThreadId, reason: "transport_closed" });
    yield* takeUntil(events, (event) => event.type === "status" && event.status === "closed");
    yield* service.start({ ...secondAttempt, offerSdp }).pipe(Effect.provide(logging));
    yield* release;
    assert.equal(yield* handoffResult(events), "The tests pass.");
    assert.include((yield* Queue.take(appended)).text, "The tests pass.");
    assert.equal((yield* stage.get(threadId)).activePane, 2);
    assert.equal(openai.asked, 1);

    assert.lengthOf(sent, 1);
    assert.deepEqual(logged, [
      [
        "live_voice.handoff.routed",
        {
          threadId,
          handoffId: telemetryHandoffId,
          turnId: sent[0]!.runId,
          route: "both",
          decisionsEnabled: true,
          decisionsStatus: "ok",
          decisionsLatencyMs: 0,
          selectedAction: "focus_pane_1",
          actionConfidence: 0.95,
          needsAgentProbability: 0.25,
          skipReason: null,
          handoffToDecisionsMs: 0,
          handoffToStageApplyMs: 0,
          handoffToAgentDispatchMs: 0,
        },
      ],
      [
        "live_voice.handoff.completed",
        {
          threadId,
          handoffId: telemetryHandoffId,
          turnId: sent[0]!.runId,
          status: "ok",
          provider: "codex",
          model: "codex-model",
          effort: null,
          serviceTier: "standard",
          agentTurnMs: 0,
          handoffToSpeechAckMs: 0,
        },
      ],
    ]);
    // The agent reads what is on screen beside the prompt, which stays the user's own words.
    assert.include(sent[0]!.message.text, "Showing the diff.");
    assert.isTrue(
      sent[0]!.message.text.endsWith(`Go to the diff and run the tests${VOICE_HANDOFF_CONTEXT}`),
    );
    assert.deepEqual(
      sent[0]!.appContext?.map(({ key }) => key),
      ["t3_stage"],
    );
    assert.include(sent[0]!.appContext?.[0]?.text, "Pane 1 (focused): the diff");
  }).pipe(Effect.scoped),
);

it.effect.each(["OpenAI fails", "the Stage has changed meanwhile", "decisions are off"] as const)(
  "the agent gets the whole request when %s",
  (why) =>
    Effect.gen(function* () {
      const { service, stage, settings, decide, ask, appended, sent, openai } = yield* makeHarness;
      yield* stage.show(threadId, { kind: "diff" });
      yield* decide("focus_item:diff", 0);
      if (why === "decisions are off")
        yield* settings.updateSettings({ liveVoiceDecisionsEnabled: false });
      if (why === "OpenAI fails")
        openai.reply = () => Effect.succeed(new Response(null, { status: 500 }));
      if (why === "the Stage has changed meanwhile") {
        const { reply } = openai;
        openai.reply = (request) =>
          stage.close(threadId, { all: true }).pipe(Effect.orDie, Effect.andThen(reply(request)));
      }
      yield* service.start({ ...attempt, offerSdp });
      yield* ask("handoff-1", "Back to the diff");
      assert.include((yield* Queue.take(appended)).text, "The tests pass.");
      assert.equal(sent[0]?.message.text, `Back to the diff${VOICE_HANDOFF_CONTEXT}`);
      assert.equal(openai.asked, why === "decisions are off" ? 0 : 1);
    }).pipe(Effect.scoped),
);

it.effect("a turn and a steer say what is on the Stage, and nothing once it is empty", () =>
  Effect.gen(function* () {
    const { stage, sent, steers, steered, type, steer, holdTurns } = yield* makeHarness;
    yield* stage.show(threadId, { kind: "diff" });
    yield* stage.close(threadId, { all: true });
    yield* type("Run the tests");
    assert.notProperty(sent[0], "appContext");

    yield* stage.show(threadId, { kind: "diff" });
    const release = yield* holdTurns;
    yield* type("And lint", "running");
    yield* stage.show(threadId, { kind: "html", artifactId: "p1", title: "Plan" });
    yield* steer("Only the server");
    yield* Queue.take(steered);
    const notes = [sent[1], steers[0]].map((input) => input?.appContext?.map(({ text }) => text));
    assert.include(notes[0]?.join(), "Pane 1: the diff");
    assert.include(notes[1]?.join(), 'Pane 1: HTML page "Plan"');
    assert.equal(steers[0]?.message.text, "Only the server");
    yield* release;
  }).pipe(Effect.scoped),
);

it.effect.each([
  { ends: "after the user is back", drop: "transport_closed" },
  { ends: "before the user is back", drop: "transport_closed" },
  // A phone that lost its audio ends the call itself.
  { ends: "before the user is back", drop: null },
])("the next call speaks a result whose turn ends $ends ($drop)", ({ ends, drop }) =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    const { service, ask, emit, appended, holdTurns, awaitTurnEnd, sent, orchestrator } = harness;
    const { realtime } = harness;
    const { events } = yield* collect(service);
    const early = ends === "before the user is back";
    yield* service.start({ ...attempt, offerSdp });
    const release = yield* holdTurns;
    yield* ask("handoff-1", "Run the tests");
    yield* takeUntil(events, (event) => event.type === "handoff" && event.phase === "working");
    if (drop === null) yield* service.stop(attempt);
    else yield* emit({ type: "closed", threadId: nativeThreadId, reason: drop });
    yield* takeUntil(events, (event) => event.type === "status" && event.status === "closed");
    if (early) {
      yield* release;
      yield* awaitTurnEnd;
      yield* TestClock.adjust("1 minute");
    }
    // A call that cannot start leaves the result to the next one.
    const { start } = realtime;
    realtime.start = () => Effect.fail(codexError("no microphone"));
    yield* Effect.flip(service.start({ ...attempt, offerSdp }));
    realtime.start = start;
    yield* service.start({ ...secondAttempt, offerSdp });
    if (!early) yield* release;
    assert.deepEqual(yield* Queue.take(appended), {
      lane: "speech",
      text: "About the user's request “Run the tests”: The tests pass.",
    });
    assert.equal(yield* handoffResult(events), "The tests pass.");
    assert.lengthOf(sent, 1);
    assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);

    // It has been said, so the call after that starts without it.
    yield* service.stop(secondAttempt);
    yield* service.start({ ...attempt, offerSdp });
    yield* ask("handoff-2", "Now lint");
    assert.include((yield* Queue.take(appended)).text, "“Now lint”");
  }).pipe(Effect.scoped),
);

it.effect("the next call repeats a result only if the last one dropped right after it", () =>
  Effect.gen(function* () {
    const { service, ask, emit, appended } = yield* makeHarness;
    const { events } = yield* collect(service);
    const spoken = Queue.take(appended).pipe(Effect.map(({ text }) => text));
    const drop = emit({
      type: "closed",
      threadId: nativeThreadId,
      reason: "transport_closed",
    }).pipe(
      Effect.andThen(
        takeUntil(events, (event) => event.type === "status" && event.status === "closed"),
      ),
    );
    yield* service.start({ ...attempt, offerSdp });
    yield* ask("handoff-1", "Run the tests");
    yield* handoffResult(events);
    assert.include(yield* spoken, "“Run the tests”");
    // The phone locked, and Codex noticed only now.
    yield* TestClock.adjust("27 seconds");
    yield* drop;
    yield* service.start({ ...secondAttempt, offerSdp });
    assert.include(yield* spoken, "“Run the tests”");

    yield* TestClock.adjust("2 minutes");
    yield* drop;
    yield* service.start({ ...attempt, offerSdp });
    yield* ask("handoff-2", "Now lint");
    assert.include(yield* spoken, "“Now lint”");
  }).pipe(Effect.scoped),
);

it.effect.each(["its client says so", "it is rejoined before anyone could say so"] as const)(
  "the next call repeats a result when this one's audio failed and %s, not when it was ended",
  (noticed) =>
    Effect.gen(function* () {
      const { service, ask, appended } = yield* makeHarness;
      const { events } = yield* collect(service);
      const spoken = Queue.take(appended).pipe(Effect.map(({ text }) => text));
      const { callId } = yield* service.start({ ...attempt, offerSdp });
      yield* ask("handoff-1", "Run the tests");
      yield* handoffResult(events);
      assert.include(yield* spoken, "“Run the tests”");
      if (noticed === "its client says so") yield* service.stop({ ...attempt, dropped: true });

      yield* service.start({ ...secondAttempt, offerSdp, rejoinOf: callId });
      yield* handoffResult(events);
      assert.include(yield* spoken, "“Run the tests”");
      yield* service.stop(secondAttempt);

      yield* service.start({ ...attempt, offerSdp });
      yield* ask("handoff-2", "Now lint");
      assert.include(yield* spoken, "“Now lint”");
    }).pipe(Effect.scoped),
);

// 736 bytes, which Codex would take as one request but the call refuses as one frame.
const REPLY = `${"The café tests pass on every région — 直した。 ".repeat(14)}Done.`;
const utf8Length = (text: string) => new TextEncoder().encode(text).byteLength;

it.effect.each([
  { cut: "a sentence", reply: REPLY.replaceAll(" — ", ". "), mark: "" },
  { cut: "a word", reply: REPLY.replaceAll("。", ""), mark: "…" },
])("speaks a long result once, up to $cut, and leaves the rest in the thread", ({ reply, mark }) =>
  Effect.gen(function* () {
    const { service, ask, appended, script, conversation } = yield* makeHarness;
    script.replies.set("Run the tests", [{ text: reply }]);
    assert.isAbove(utf8Length(reply), 600);
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    yield* ask("handoff-1", "Run the tests");
    yield* handoffResult(events);
    const [spoken, ...more] = Array.from(yield* Queue.clear(appended), ({ text }) => text);
    assert.lengthOf(more, 0);
    assert.isAtMost(utf8Length(spoken!), 500);
    assert.isAbove(utf8Length(spoken!), 350);
    assert.isTrue(spoken!.isWellFormed());
    const tail = `${mark} Full details are in the thread.`;
    assert.isTrue(spoken!.endsWith(tail));
    const said = spoken!.slice("About the user's request “Run the tests”: ".length, -tail.length);
    assert.isTrue(reply.startsWith(`${said} `));
    if (mark === "") assert.isTrue(said.endsWith("。"));
    assert.deepInclude(yield* conversation, ["assistant", reply, true]);
  }).pipe(Effect.scoped),
);

it.effect.each([
  { codex: "takes", answer: Effect.void, left: "nothing" },
  { codex: "refuses", answer: Effect.fail("no such method"), left: "all of it" },
  { codex: "never confirms", answer: Effect.never, left: "all of it" },
])("leaves the client $left when Codex $codex a result", ({ answer, left }) =>
  Effect.gen(function* () {
    const { service, ask, realtime } = yield* makeHarness;
    realtime.appendSpeech = () => answer.pipe(Effect.mapError(codexError));
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    yield* ask("handoff-1", "Run the tests");
    const done = (yield* asTimePasses(
      "1 second",
      takeUntil(events, (event) => event.type === "handoff" && event.done),
    )).at(-1);
    assert.isTrue(done?.type === "handoff");
    if (done?.type !== "handoff") return;
    // Only a result Codex confirmed whole keeps the client from sending it.
    assert.equal(done.deliveredByServer, left === "nothing" ? true : undefined);
    assert.equal(done.text, "The tests pass.");
  }).pipe(Effect.scoped),
);

it.effect("rejoining goes on with its own call, never another device's", () =>
  Effect.gen(function* () {
    const { service, counts } = yield* makeHarness;
    const phone = yield* service.start({ ...attempt, offerSdp });
    // The phone lost its audio before the server noticed, and calls again.
    const again = yield* service.start({ ...attempt, offerSdp, rejoinOf: phone.callId });
    assert.equal(counts.stops, 1);
    const desktop = yield* service.start({ ...secondAttempt, offerSdp });
    const refused = yield* Effect.flip(
      service.start({ ...attempt, offerSdp, rejoinOf: again.callId }),
    );
    assert.match(refused.message, /on another device/);
    assert.equal(counts.stops, 2);
    const { snapshot } = yield* collect(service);
    assert.equal(snapshot.type === "snapshot" ? snapshot.calls[0]?.callId : null, desktop.callId);
    // Once that call has ended, the same offer works.
    yield* service.stop(secondAttempt);
    yield* service.start({ ...attempt, offerSdp, rejoinOf: again.callId });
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
      providerInstanceId: ProviderInstanceId.make("codex"),
      error: "session expired",
      dropped: true,
    });
  }).pipe(Effect.scoped),
);

const REFUSED_TEXT = "Context append text must not exceed 500 tokens.";

it.effect("a call goes on when Codex refuses text added to it", () =>
  Effect.gen(function* () {
    const { service, emit, appended } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    yield* emit({ type: "error", threadId: nativeThreadId, message: REFUSED_TEXT });
    // Read after the error, so an ended call would show here first.
    yield* emit({
      type: "transcript",
      threadId: nativeThreadId,
      role: "user",
      text: "Still",
      done: false,
    });
    const seen = yield* takeUntil(events, (event) => event.type === "transcript");
    assert.notInclude(
      seen.map((event) => (event.type === "status" ? event.status : event.type)),
      "closed",
    );
    yield* service.sendText({ threadId, text: "Are you there?" });
    assert.equal((yield* Queue.take(appended)).text, "Are you there?");
  }).pipe(Effect.scoped),
);

it.effect.each([
  // Codex 0.180 ends the call right after any error, and its reason does not say why.
  { closes: "at once", reason: "error", after: "0 seconds", error: REFUSED_TEXT },
  { closes: "at once without a reason", reason: undefined, after: "1 second", error: REFUSED_TEXT },
  { closes: "at once, asked to", reason: "requested", after: "0 seconds", error: undefined },
  { closes: "much later", reason: "transport_closed", after: "1 minute", error: undefined },
] as const)("explains a close after refused text when it comes $closes", (scenario) =>
  Effect.gen(function* () {
    const { service, emit } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    yield* emit({ type: "error", threadId: nativeThreadId, message: REFUSED_TEXT });
    // A phrase after it shows that the error has been handled before time passes.
    const phrase = { type: "transcript", threadId: nativeThreadId, role: "user" } as const;
    yield* emit({ ...phrase, text: "Still", done: false });
    yield* takeUntil(events, (event) => event.type === "transcript");
    yield* TestClock.adjust(scenario.after);
    yield* emit({
      type: "closed",
      threadId: nativeThreadId,
      ...(scenario.reason === undefined ? {} : { reason: scenario.reason }),
    });
    const closed = (yield* takeUntil(
      events,
      (event) => event.type === "status" && event.status === "closed",
    )).at(-1);
    assert.equal(closed?.type === "status" ? closed.error : null, scenario.error);
  }).pipe(Effect.scoped),
);

/** The user messages saved for typed text, oldest first. */
const typedRows = (orchestrator: Orchestrator.OrchestratorV2["Service"]) =>
  orchestrator
    .getThreadProjection(threadId)
    .pipe(
      Effect.map(({ messages }) =>
        messages.flatMap(({ role, runId, text }) =>
          role === "user" && runId === null ? [text] : [],
        ),
      ),
    );

it.effect("saves a typed message and has the call answer it", () =>
  Effect.gen(function* () {
    const { service, appended, orchestrator, sent } = yield* makeHarness;
    const typed = { threadId, text: "Use port 4000" };
    assert.match(
      (yield* Effect.flip(service.sendText(typed))).message,
      /no live call on this thread/,
    );
    yield* service.start({ ...attempt, offerSdp });
    yield* service.sendText(typed);
    // No note tells the call to keep it to itself, and no turn runs for it.
    assert.deepEqual(yield* Queue.clear(appended), [
      { lane: "text", role: "user", text: "Use port 4000" },
    ]);
    assert.lengthOf(sent, 0);
    // The same words typed twice are two messages.
    yield* service.sendText(typed);
    assert.deepEqual(yield* typedRows(orchestrator), ["Use port 4000", "Use port 4000"]);
  }).pipe(Effect.scoped),
);

it.effect("a typed message the call refused is saved once, when it is sent again", () =>
  Effect.gen(function* () {
    const { service, appended, realtime, orchestrator } = yield* makeHarness;
    const appendText = realtime.appendText!;
    yield* service.start({ ...attempt, offerSdp });
    const typed = { threadId, text: "Use port 4000", attemptId: secondAttemptId };
    realtime.appendText = () => Effect.fail(codexError("busy"));
    assert.match(
      (yield* Effect.flip(service.sendText(typed))).message,
      /did not take that message/,
    );
    assert.deepEqual(yield* typedRows(orchestrator), []);

    realtime.appendText = appendText;
    const { messageId } = yield* service.sendText(typed);
    assert.deepEqual(yield* typedRows(orchestrator), ["Use port 4000"]);
    // A client that missed the answer sends it once more. The call has already heard it.
    assert.deepEqual(yield* service.sendText(typed), { messageId });
    assert.lengthOf(yield* Queue.clear(appended), 1);
    assert.deepEqual(yield* typedRows(orchestrator), ["Use port 4000"]);
  }).pipe(Effect.scoped),
);

it.effect("a typed message an earlier call may have is not said again by the next one", () =>
  Effect.gen(function* () {
    const { service, realtime, orchestrator, appended, starts } = yield* makeHarness;
    const appendText = realtime.appendText!;
    const typed = { threadId, text: "Use port 4000", attemptId };
    yield* service.start({ ...attempt, offerSdp });
    // The connection to Codex breaks after the request left, and the reply to the client is lost.
    realtime.appendText = () =>
      Effect.fail(
        new ProviderAdapter.ProviderAdapterProtocolError({
          driver: ProviderDriverKind.make("codex"),
          detail: "The app-server exited",
          reason: "outcome_unknown",
        }),
      );
    const { messageId } = yield* service.sendText(typed);
    realtime.appendText = appendText;

    yield* service.start({ ...secondAttempt, offerSdp });
    assert.deepEqual(yield* service.sendText(typed), { messageId });
    assert.lengthOf(yield* Queue.clear(appended), 0);
    assert.deepEqual(yield* typedRows(orchestrator), ["Use port 4000"]);
    // The next call knows it all the same, from the thread it starts with.
    assert.deepEqual(starts.at(-1)?.initialItems, [{ role: "user", text: "Use port 4000" }]);
  }).pipe(Effect.scoped),
);

it.effect("a typed message Codex may have heard is neither repeated nor lost", () =>
  Effect.gen(function* () {
    const { service, realtime, orchestrator } = yield* makeHarness;
    yield* service.start({ ...attempt, offerSdp });
    const asked = yield* Queue.unbounded<string>();
    realtime.appendText = ({ text }) => Queue.offer(asked, text).pipe(Effect.andThen(Effect.never));
    const typed = { threadId, text: "Use port 4000", attemptId: secondAttemptId };
    // The client drops off while Codex has not answered, then sends the same message again.
    const first = yield* service.sendText(typed).pipe(Effect.forkChild);
    yield* Queue.take(asked);
    yield* Fiber.interrupt(first);
    const again = yield* service.sendText(typed).pipe(Effect.forkChild);
    yield* asTimePasses("5 seconds", Fiber.join(again));
    assert.lengthOf(yield* Queue.clear(asked), 0);
    assert.deepEqual(yield* typedRows(orchestrator), ["Use port 4000"]);
  }).pipe(Effect.scoped),
);

it.effect.each([
  { on: "a pool's best account", threadOn: "claude", pool: true, seat: "codex-work" },
  { on: "its pool's best account", threadOn: "codex-auto", pool: true, seat: "codex-work" },
  { on: "any account in a spent pool", threadOn: "claude", pool: "spent", seat: "codex-home" },
  { on: "a pool before its own account", threadOn: "codex", pool: true, seat: "codex-work" },
  { on: "its account in a pool, apart", threadOn: "codex-work", pool: true, seat: "codex-work" },
  { on: "the first Codex account", threadOn: "claude", pool: false, seat: "codex" },
  { on: "its own Codex account", threadOn: "codex-home", pool: false, seat: "codex-home" },
  { on: "the chosen account", threadOn: "claude", pool: true, chosen: "codex", seat: "codex" },
  {
    on: "a pool when the chosen account is off",
    threadOn: "claude",
    pool: true,
    chosen: "codex",
    off: "codex",
    seat: "codex-work",
  },
  {
    on: "the account the client names",
    threadOn: "claude",
    pool: true,
    chosen: "codex",
    named: "codex-home",
    seat: "codex-home",
  },
] as const)("a $threadOn thread calls on $on", (scenario) =>
  Effect.gen(function* () {
    const { threadOn, seat, pool } = scenario;
    const members = ["codex-home", "codex-work"];
    const { service, opened, settings, setProviderEnabled } = yield* makeHarnessWith({
      threadOn,
      accounts: members,
      ...(pool === false
        ? {}
        : { pool: { members, ...(pool === "spent" ? {} : { best: "codex-work" }) } }),
    });
    if ("chosen" in scenario)
      yield* settings.updateSettings({
        liveVoiceProviderInstanceId: ProviderInstanceId.make(scenario.chosen),
      });
    if ("off" in scenario) yield* setProviderEnabled(scenario.off, false);
    yield* service.start({
      ...attempt,
      offerSdp,
      ...("named" in scenario
        ? { providerInstanceId: ProviderInstanceId.make(scenario.named) }
        : {}),
    });
    assert.deepEqual(
      opened.map(({ modelSelection, providerSessionId, turnless }) => ({
        seat: modelSelection.instanceId as string,
        providerSessionId: providerSessionId as string,
        // Without it, a pool refuses its account and the thread's own agent loses its T3 tools.
        turnless,
      })),
      [
        {
          seat,
          providerSessionId: `live-voice:${threadId}:${seat}`,
          turnless: true,
        },
      ],
    );
  }).pipe(Effect.scoped),
);

it.effect.each([
  {
    case: "passes over a signed-out account",
    options: { threadOn: "claude", checks: { codex: "signed out" } },
    seats: ["codex-home"],
  },
  {
    case: "prefers a ready account to one not checked yet",
    options: { threadOn: "claude", checks: { codex: "not checked" } },
    seats: ["codex-home"],
  },
  {
    case: "passes over a pool's signed-out members",
    options: {
      threadOn: "claude",
      checks: { "codex-home": "signed out" },
      pool: { members: ["codex-home", "codex-work"] },
    },
    seats: ["codex-work"],
  },
  {
    case: "passes over a signed-out chosen account",
    options: { threadOn: "claude", checks: { codex: "signed out" } },
    chosen: "codex",
    seats: ["codex-home"],
  },
  {
    case: "uses an account before its first check",
    options: {
      threadOn: "claude",
      checks: { codex: "not checked", "codex-home": "not checked", "codex-work": "not checked" },
    },
    seats: ["codex"],
  },
  {
    case: "tries the next account when one does not open",
    options: { threadOn: "claude" },
    failing: ["codex"],
    seats: ["codex", "codex-home"],
  },
] satisfies ReadonlyArray<{
  case: string;
  options: HarnessOptions;
  chosen?: string;
  failing?: ReadonlyArray<string>;
  seats: ReadonlyArray<string>;
}>)("a call $case", (scenario) =>
  Effect.gen(function* () {
    const { service, opened, settings, failingOpens } = yield* makeHarnessWith({
      accounts: ["codex-home", "codex-work"],
      ...scenario.options,
    });
    if ("chosen" in scenario && scenario.chosen !== undefined)
      yield* settings.updateSettings({
        liveVoiceProviderInstanceId: ProviderInstanceId.make(scenario.chosen),
      });
    if ("failing" in scenario)
      for (const account of scenario.failing ?? []) failingOpens.add(account);
    yield* service.start({ ...attempt, offerSdp });
    assert.deepEqual(
      opened.map(({ modelSelection }) => modelSelection.instanceId as string),
      scenario.seats,
    );
  }).pipe(Effect.scoped),
);

it.effect("says why no account can call", () =>
  Effect.gen(function* () {
    const signedOut = yield* makeHarnessWith({ checks: { codex: "signed out" } });
    assert.match(
      (yield* Effect.flip(signedOut.service.start({ ...attempt, offerSdp }))).message,
      /No Codex account is ready/,
    );
    assert.lengthOf(signedOut.opened, 0);

    const expired = yield* makeHarnessWith({ accounts: ["codex-home"] });
    expired.failingOpens.add("codex").add("codex-home");
    assert.match(
      (yield* Effect.flip(expired.service.start({ ...attempt, offerSdp }))).message,
      /401 Unauthorized on codex\.$/,
    );
  }).pipe(Effect.scoped),
);

it.effect("checks at the start that a prepared call may still go ahead", () =>
  Effect.gen(function* () {
    const { service, opened, settings, starts, setProviderEnabled } = yield* makeHarnessWith({
      threadOn: "claude",
      accounts: ["codex-home"],
    });
    const seats = () => opened.map(({ modelSelection }) => modelSelection.instanceId as string);
    yield* service.prepare(attempt);
    assert.deepEqual(seats(), ["codex"]);
    yield* settings.updateSettings({ liveVoiceEnabled: false });
    assert.match(
      (yield* Effect.flip(service.start({ ...attempt, offerSdp }))).message,
      /turned off/,
    );
    assert.lengthOf(starts, 0);

    yield* settings.updateSettings({ liveVoiceEnabled: true });
    yield* service.prepare(attempt);
    yield* settings.updateSettings({
      liveVoiceProviderInstanceId: ProviderInstanceId.make("codex-home"),
    });
    yield* service.start({ ...attempt, offerSdp });
    assert.deepEqual(
      starts.map(({ providerThreadId }) => providerThreadId),
      [nativeThreadOn("codex-home")],
    );
    yield* service.stop(attempt);

    yield* service.prepare(attempt);
    yield* setProviderEnabled("codex-home", false);
    yield* service.start({ ...attempt, offerSdp });
    assert.equal(starts.at(-1)?.providerThreadId, nativeThreadOn("codex"));
  }).pipe(Effect.scoped),
);

it.effect("a prepared call moves to the account its pool has come to prefer", () =>
  Effect.gen(function* () {
    const { service, opened, starts, setPoolBest, failingOpens } = yield* makeHarnessWith({
      threadOn: "claude",
      accounts: ["codex-home", "codex-work"],
      pool: { members: ["codex-home", "codex-work"], best: "codex-work" },
    });
    const seats = () => opened.map(({ modelSelection }) => modelSelection.instanceId as string);
    yield* service.prepare(attempt);
    setPoolBest("codex-home");
    yield* service.start({ ...attempt, offerSdp });
    assert.equal(starts.at(-1)?.providerThreadId, nativeThreadOn("codex-home"));
    assert.deepEqual(seats(), ["codex-work", "codex-home"]);
    yield* service.stop(attempt);

    // One that did not open a moment ago is not worth the wait again.
    opened.length = 0;
    failingOpens.add("codex-home");
    yield* TestClock.adjust("3 minutes");
    yield* service.prepare(attempt);
    yield* service.start({ ...attempt, offerSdp });
    assert.equal(starts.at(-1)?.providerThreadId, nativeThreadOn("codex-work"));
    assert.deepEqual(seats(), ["codex-home", "codex-work"]);
  }).pipe(Effect.scoped),
);

it.effect("a call on another account outlives the thread's own provider changes", () =>
  Effect.gen(function* () {
    const { service, ask, sent, appended } = yield* makeHarnessWith({
      threadOn: "claude",
      accounts: ["codex-home", "codex-work"],
      pool: { members: ["codex-home", "codex-work"], best: "codex-work" },
    });
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    yield* ask("handoff-1", "Fix it", nativeThreadOn("codex-work"));
    assert.equal(yield* handoffResult(events), "The tests pass.");
    yield* service.configure({
      threadId,
      handoffConfig: handoffConfig("codex", "approval-required"),
    });
    yield* ask("handoff-2", "Fix it", nativeThreadOn("codex-work"));
    assert.equal(yield* handoffResult(events), "The tests pass.");
    assert.deepEqual(
      sent.map(({ modelSelection }) => modelSelection.instanceId as string),
      ["claude", "codex"],
    );
    yield* service.sendText({ threadId, text: "Thanks" });
    assert.deepEqual(
      (yield* takeContext(appended)).map(({ text }) => text),
      ["Thanks"],
    );
    assert.deepEqual(yield* service.stop(attempt), { stopped: true });
  }).pipe(Effect.scoped),
);

it.effect("does not call while live voice is off, or without a Codex account", () =>
  Effect.gen(function* () {
    const { service, settings, setProviderEnabled, opened } = yield* makeHarnessWith({
      threadOn: "claude",
    });
    yield* settings.updateSettings({ liveVoiceEnabled: false });
    assert.match((yield* Effect.flip(service.prepare(attempt))).message, /turned off/);
    yield* settings.updateSettings({ liveVoiceEnabled: true });
    yield* setProviderEnabled("codex", false);
    assert.match(
      (yield* Effect.flip(service.start({ ...attempt, offerSdp }))).message,
      /needs a Codex account/,
    );
    assert.lengthOf(opened, 0);
  }).pipe(Effect.scoped),
);

it.effect("asks Codex for a realtime model only when one is chosen", () =>
  Effect.gen(function* () {
    const { service, starts, settings } = yield* makeHarness;
    yield* service.start({ ...attempt, offerSdp });
    yield* settings.updateSettings({ liveVoiceModel: "gpt-live-1.2-codex" });
    yield* service.start({ ...attempt, offerSdp });
    yield* service.start({ ...attempt, offerSdp, model: "gpt-live-custom" });
    assert.notProperty(starts[0], "model");
    assert.deepEqual(
      starts.slice(1).map(({ model }) => model),
      ["gpt-live-1.2-codex", "gpt-live-custom"],
    );
  }).pipe(Effect.scoped),
);

it.effect(
  "a composer pick during Decisions wins over an earlier agent change and its own handoffs",
  () =>
    Effect.gen(function* () {
      const { service, decide, openai, orchestrator, ask, sent } = yield* makeHarness;
      const { events } = yield* collect(service);
      const initial = handoffConfig("codex", "approval-required");
      yield* service.start({ ...attempt, offerSdp, handoffConfig: initial });
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("mcp:effort"),
        threadId,
        modelSelection: {
          ...initial.modelSelection,
          options: [{ id: "reasoningEffort", value: "low" }],
        },
      });
      yield* decide("none", 1);
      const { reply } = openai;
      const picked = handoffConfig("claude", "approval-required");
      openai.reply = (request) =>
        service
          .configure({ threadId, handoffConfig: picked })
          .pipe(Effect.orDie, Effect.andThen(reply(request)));
      yield* ask("draft1", "First");
      yield* handoffResult(events);
      openai.reply = reply;
      yield* ask("draft2", "Second");
      yield* handoffResult(events);
      assert.deepEqual(
        sent.map((turn) => turn.modelSelection),
        [picked.modelSelection, picked.modelSelection],
      );

      // A newer change back to the same saved value must also supersede a draft.
      yield* service.configure({ threadId, handoffConfig: initial });
      for (const [index, modelSelection] of [
        initial.modelSelection,
        picked.modelSelection,
      ].entries()) {
        yield* orchestrator.dispatch({
          type: "provider.switch",
          threadId,
          commandId: CommandId.make(`mcp:change-${index}`),
          modelSelection,
        });
      }
      yield* ask("draft3", "Third");
      yield* handoffResult(events);
      assert.deepEqual(sent[2]?.modelSelection, picked.modelSelection);
    }).pipe(Effect.scoped),
);

it.effect("the next handoff uses the provider and permissions configured during the call", () =>
  Effect.gen(function* () {
    const { service, ask, sent, orchestrator, counts } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* service.start({
      ...attempt,
      offerSdp,
      handoffConfig: handoffConfig("codex", "approval-required"),
    });
    const handoff = (handoffId: string) =>
      ask(handoffId, "Fix it").pipe(Effect.andThen(handoffResult(events)));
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
    // No composer is listening to echo the MCP change back to the call.
    const modelSelection = {
      ...handoffConfig("codex", "full-access").modelSelection,
      options: [{ id: "reasoningEffort", value: "low" }],
    };
    yield* orchestrator.dispatch({
      type: "provider.switch",
      threadId,
      commandId: CommandId.make("mcp:switch"),
      modelSelection,
    });
    yield* handoff("handoff-3");
    assert.deepEqual(sent[2]?.modelSelection, modelSelection);
    yield* service.configure({
      threadId,
      handoffConfig: { ...handoffConfig("claude", "approval-required"), interactionMode: "plan" },
    });
    yield* handoff("handoff-4");
    assert.deepEqual(sent[3]?.modelSelection, modelSelection);
    assert.deepInclude(sent[3]?.appThread, {
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    assert.equal(counts.starts, 1);
    assert.equal(counts.stops, 0);
  }).pipe(Effect.scoped),
);

it.effect.each(["before the first request", "between requests"] as const)(
  "keeps thread modes tightened %s",
  (when) =>
    Effect.gen(function* () {
      const { service, ask, sent, setThreadModes } = yield* makeHarness;
      const { events } = yield* collect(service);
      yield* service.start({
        ...attempt,
        offerSdp,
        handoffConfig: handoffConfig("codex", "full-access"),
      });
      if (when === "between requests") {
        yield* ask("first", "Run the tests");
        yield* handoffResult(events);
        assert.equal(sent[0]?.runtimePolicy.runtimeMode, "full-access");
      }
      yield* setThreadModes("desktop:tighten", "approval-required", "plan");
      yield* ask("strict", "Check the fees");
      yield* handoffResult(events);
      assert.deepInclude(sent.at(-1)?.appThread, {
        runtimeMode: "approval-required",
        interactionMode: "plan",
      });
    }).pipe(Effect.scoped),
);

it.effect("uses thread modes set while start waits for the previous call to end", () =>
  Effect.gen(function* () {
    const { service, realtime, setThreadModes, ask, sent } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    const stopping = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    const stop = realtime.stop;
    realtime.stop = (input) =>
      Deferred.succeed(stopping, undefined).pipe(
        Effect.andThen(Deferred.await(stopped)),
        Effect.andThen(stop(input)),
      );
    const replacing = yield* service
      .start({
        ...secondAttempt,
        offerSdp,
        handoffConfig: handoffConfig("codex", "full-access"),
      })
      .pipe(Effect.forkScoped);
    yield* Deferred.await(stopping);
    yield* setThreadModes("desktop:tighten", "approval-required", "plan");
    yield* Deferred.succeed(stopped, undefined);
    yield* Fiber.join(replacing);
    yield* ask("strict", "Run the tests");
    yield* handoffResult(events);
    assert.deepInclude(sent[0]?.appThread, {
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
  }).pipe(Effect.scoped),
);

it.effect("a replaced call's late mode update leaves the new call's stricter pick in force", () =>
  Effect.gen(function* () {
    const { service, script, ask, sent, setThreadModes } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* setThreadModes("desktop:initial", "approval-required", "plan");
    yield* service.start({
      ...attempt,
      offerSdp,
      handoffConfig: handoffConfig("codex", "full-access"),
    });
    const picked = yield* Deferred.make<void>();
    const replace = yield* Deferred.make<void>();
    script.afterSequenceRead = Deferred.succeed(picked, undefined).pipe(
      Effect.andThen(Deferred.await(replace)),
    );
    const replacing = yield* service
      .start({
        ...secondAttempt,
        offerSdp,
        handoffConfig: { ...handoffConfig("codex", "approval-required"), interactionMode: "plan" },
      })
      .pipe(Effect.forkScoped);
    yield* Deferred.await(picked);
    yield* ask("first", "Run the tests");
    yield* handoffResult(events);
    assert.deepInclude(sent[0]?.appThread, {
      runtimeMode: "full-access",
      interactionMode: "default",
    });
    yield* Deferred.succeed(replace, undefined);
    yield* Fiber.join(replacing);
    yield* ask("second", "Check the fees");
    yield* handoffResult(events);
    assert.deepInclude(sent[1]?.appThread, {
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
  }).pipe(Effect.scoped),
);

it.effect.each([
  { runtimeMode: "approval-required", interactionMode: "default", duringSend: false },
  { runtimeMode: "full-access", interactionMode: "plan", duringSend: true },
] as const)(
  "queues a voice request when the running turn has different modes ($runtimeMode, $interactionMode)",
  ({ runtimeMode, interactionMode, duringSend }) =>
    Effect.gen(function* () {
      const { service, type, holdTurns, ask, sent, steers, script, setThreadModes, orchestrator } =
        yield* makeHarness;
      const { events } = yield* collect(service);
      yield* setThreadModes("desktop:initial", "full-access", "default");
      yield* service.start({ ...attempt, offerSdp });
      const release = yield* holdTurns;
      yield* type("Run the tests", "running");
      const tighten = setThreadModes("desktop:tighten", runtimeMode, interactionMode);
      if (duringSend) {
        const sending = yield* Deferred.make<void>();
        const send = yield* Deferred.make<void>();
        script.beforeDispatch = Deferred.succeed(sending, undefined).pipe(
          Effect.andThen(Deferred.await(send)),
        );
        yield* ask("strict", "Check the fees");
        yield* Deferred.await(sending);
        yield* tighten;
        yield* Deferred.succeed(send, undefined);
      } else {
        yield* tighten;
        yield* ask("strict", "Check the fees");
      }
      yield* takeUntil(events, (event) => event.type === "handoff" && event.phase === "working");
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(runs[1]?.status, "queued");
      assert.isUndefined(runs[1]?.steerWhenReadyRunId);
      assert.lengthOf(steers, 0);
      yield* release;
      yield* handoffResult(events);
      assert.deepInclude(sent[1]?.appThread, { runtimeMode, interactionMode });
      assert.lengthOf(steers, 0);
    }).pipe(Effect.scoped),
);

it.effect("uses the thread's newer modes when configure waited for a handoff to send", () =>
  Effect.gen(function* () {
    const { service, ask, script, sent, setThreadModes } = yield* makeHarness;
    const { events } = yield* collect(service);
    const config = handoffConfig("codex", "full-access");
    yield* service.start({ ...attempt, offerSdp, handoffConfig: config });
    const sending = yield* Deferred.make<void>();
    const send = yield* Deferred.make<void>();
    script.beforeDispatch = Deferred.succeed(sending, undefined).pipe(
      Effect.andThen(Deferred.await(send)),
    );
    yield* ask("first", "Run the tests");
    yield* Deferred.await(sending);
    const picked = yield* Deferred.make<void>();
    script.afterSequenceRead = Deferred.succeed(picked, undefined);
    const configure = yield* service
      .configure({ threadId, handoffConfig: config })
      .pipe(Effect.forkScoped);
    yield* Deferred.await(picked);
    assert.isUndefined(configure.pollUnsafe());
    yield* setThreadModes("desktop:tighten", "approval-required", "plan");
    yield* Deferred.succeed(send, undefined);
    assert.deepEqual(yield* Fiber.join(configure), { configured: true });
    yield* handoffResult(events);
    yield* ask("second", "Check the fees");
    yield* handoffResult(events);
    assert.lengthOf(sent, 2);
    for (const turn of sent)
      assert.deepInclude(turn.appThread, {
        runtimeMode: "approval-required",
        interactionMode: "plan",
      });
  }).pipe(Effect.scoped),
);

it.effect(
  "tells why stricter permissions must wait for the turn, and sends nothing until then",
  () =>
    Effect.gen(function* () {
      const { service, ask, awaitTurnEnd, holdTurns, orchestrator, sent, spokenOn, steers } =
        yield* makeHarness;
      const { events } = yield* collect(service);
      yield* service.start({
        ...attempt,
        offerSdp,
        handoffConfig: handoffConfig("claude", "full-access"),
      });
      const release = yield* holdTurns;
      yield* ask("first", "Run the tests");
      yield* takeUntil(events, (event) => event.type === "handoff" && event.phase === "working");
      yield* orchestrator
        .streamStoredEventsFrom({ threadId, eventType: "provider-turn.updated" })
        .pipe(
          Stream.takeUntil(
            ({ event }) =>
              event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.runDrain,
        );
      yield* service.configure({
        threadId,
        handoffConfig: handoffConfig("claude", "approval-required"),
      });
      for (const [handoffId, request] of [
        ["second", "Clean up the files"],
        ["third", "Clean up, please"],
      ] as const) {
        yield* ask(handoffId, request);
        assert.equal(
          yield* handoffResult(events),
          "The agent is still working with the old permissions. Stop it, or ask again when it's done.",
        );
        assert.include(yield* spokenOn(threadId), request);
      }
      assert.lengthOf(sent, 1);
      assert.lengthOf(steers, 0);
      yield* release;
      yield* handoffResult(events);
      yield* awaitTurnEnd;
      yield* ask("fourth", "Now clean up the files");
      yield* handoffResult(events);
      assert.lengthOf(sent, 2);
      assert.equal(sent[1]?.runtimePolicy.runtimeMode, "approval-required");
    }).pipe(Effect.scoped),
);

it.effect("fails a handoff if it cannot apply the picked modes", () =>
  Effect.gen(function* () {
    const { service, ask, script, sent } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* service.start({
      ...attempt,
      offerSdp,
      handoffConfig: handoffConfig("codex", "full-access"),
    });
    script.refuseMode = true;
    yield* ask("refused", "Run the tests");
    assert.match((yield* handoffResult(events)) ?? "", /T3 could not complete that request/);
    assert.lengthOf(sent, 0);
    script.refuseMode = false;
    yield* ask("retry", "Check the fees");
    yield* handoffResult(events);
    assert.equal(sent[0]?.runtimePolicy.runtimeMode, "full-access");
  }).pipe(Effect.scoped),
);

it.effect("rejoining with stricter modes leaves the owed turn alone and queues new work", () =>
  Effect.gen(function* () {
    const { service, ask, sent, holdTurns, eventSink, orchestrator } = yield* makeHarness;
    const { events } = yield* collect(service);
    const { callId } = yield* service.start({
      ...attempt,
      offerSdp,
      handoffConfig: handoffConfig("codex", "full-access"),
    });
    const release = yield* holdTurns;
    yield* ask("owed", "Run the tests");
    yield* eventSink.stream({ threadId, eventType: "provider-turn.updated" }).pipe(
      Stream.takeUntil(
        ({ event }) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
      Stream.runDrain,
    );
    yield* service.stop({ ...attempt, dropped: true });
    const rejoined = yield* service.start({
      ...secondAttempt,
      offerSdp,
      rejoinOf: callId,
      handoffConfig: { ...handoffConfig("codex", "approval-required"), interactionMode: "plan" },
    });
    yield* takeUntil(
      events,
      (event) =>
        event.type === "handoff" && event.callId === rejoined.callId && event.phase === "working",
    );
    yield* ask("new", "Check the fees");
    yield* takeUntil(
      events,
      (event) => event.type === "handoff" && event.handoffId === "new" && event.phase === "working",
    );
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      runs.map(({ status }) => status),
      ["running", "queued"],
    );
    assert.equal(sent[0]?.runtimePolicy.runtimeMode, "full-access");
    yield* release;
    yield* takeUntil(
      events,
      (event) => event.type === "handoff" && event.handoffId === "new" && event.done,
    );
    assert.deepInclude(sent[1]?.appThread, {
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    assert.lengthOf(sent, 2);
  }).pipe(Effect.scoped),
);

const strictCallModes = {
  ...handoffConfig("codex", "approval-required"),
  interactionMode: "plan",
} as const;
const looseCallModes = handoffConfig("codex", "full-access");

it.effect.each([
  { pick: "looser", threadModes: strictCallModes, callModes: looseCallModes },
  { pick: "stricter", threadModes: looseCallModes, callModes: strictCallModes },
])(
  "an owed request on the thread a call left keeps the stricter modes (with a $pick pick)",
  ({ threadModes, callModes }) =>
    Effect.gen(function* () {
      const { service, addThread, ask, sent, decide, openai, setThreadModes } = yield* makeHarness;
      const { events } = yield* collect(service);
      const markets = yield* addThread("Markets RS", "markets-rs");
      yield* setThreadModes(
        "desktop:initial",
        threadModes.runtimeMode,
        threadModes.interactionMode,
      );
      yield* decide("none", 1);
      const { callId } = yield* service.start({
        ...attempt,
        offerSdp,
        handoffConfig: callModes,
      });
      const deciding = yield* Deferred.make<void>();
      const { reply } = openai;
      openai.reply = () => Deferred.succeed(deciding, undefined).pipe(Effect.andThen(Effect.never));
      yield* ask("owed", "Run the tests");
      yield* Deferred.await(deciding);
      yield* service.switchThread({ threadId, callId, toThreadId: markets });
      yield* service.stop({ ...attempt, dropped: true });
      openai.reply = reply;
      yield* service.start({ ...secondAttempt, threadId: markets, offerSdp, rejoinOf: callId });
      assert.equal(yield* handoffResult(events), "The tests pass.");
      assert.equal(sent[0]?.threadId, threadId);
      assert.deepInclude(sent[0]?.appThread, {
        runtimeMode: "approval-required",
        interactionMode: "plan",
      });
      assert.lengthOf(sent, 1);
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

/** What the call is only told, leaving out results it is given to say. */
const takeContext = <A extends { readonly lane: "speech" | "text" }>(
  appended: Queue.Queue<A>,
  count = 1,
) =>
  Stream.fromQueue(appended).pipe(
    Stream.filter(({ lane }) => lane === "text"),
    Stream.take(count),
    Stream.runCollect,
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
    const { service, type, appended, ask } = yield* makeHarness;
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    yield* ask("handoff-1", "Run the tests");
    yield* handoffResult(events);
    assert.deepEqual(yield* Queue.take(appended), {
      lane: "speech",
      text: "About the user's request “Run the tests”: The tests pass.",
    });

    // Runs are shared in order, so an echoed handoff would come before this.
    yield* type("Check the types");
    const shared = yield* Queue.take(appended);
    assert.match(shared.text, /^\[Context only/);
    assert.deepEqual(partsOf(shared), turn("Check the types"));
    assert.lengthOf(yield* Queue.clear(appended), 0);
  }).pipe(Effect.scoped),
);

/** Code, JSON and links take far more tokens than their length suggests. */
const LONG_ANSWER = Array.from({ length: 60 }, (_, index) =>
  [
    `Fixed step ${index} in https://example.com/a/${index}?token=xZ9%2Fq&next=%2Fcb#L${index}.`,
    '```json\n{"id":"8f3a-91bc","ok":[true,false,null],"path":"src/a_b.ts"}\n```',
  ].join("\n"),
).join("\n\n");

it.effect("keeps everything it adds to a call within what Codex takes at once", () =>
  Effect.gen(function* () {
    const { service, type, appended, script, finishSubagent, ask } = yield* makeHarness;
    const { events } = yield* collect(service);
    const request = `Explain ${"the failing build ".repeat(400)}`.trim();
    script.replies.set(request, [{ text: LONG_ANSWER }]).set("Say it", [{ text: LONG_ANSWER }]);
    assert.isAbove(new TextEncoder().encode(LONG_ANSWER).byteLength, 3_600);
    yield* service.start({ ...attempt, offerSdp });
    yield* type(request);
    const shared = yield* Queue.take(appended);
    // Measured as sent, with the note in front. The long request leaves room for the answer.
    assert.isTrue(fitsLiveVoiceText(shared.text));
    assert.match(shared.text, /^\[Context only.*Request: Explain.*Answer: Fixed step 0.*…$/s);

    yield* service.sendText({ threadId, text: LONG_ANSWER });
    const typed = yield* Queue.take(appended);
    assert.isTrue(fitsLiveVoiceText(typed.text));

    yield* finishSubagent("long", LONG_ANSWER, `${"a".repeat(99)}😀 and more`);
    const checkIn = (yield* handoffResult(events)) ?? "";
    assert.isTrue(fitsLiveVoiceText(checkIn));
    assert.isTrue(checkIn.isWellFormed());
    assert.isTrue(checkIn.startsWith(`${"a".repeat(99)}😀 completed`));
    const spoken = yield* Queue.clear(appended);
    assert.isTrue(spoken.every(({ lane, text }) => lane === "speech" && utf8Length(text) <= 500));
    assert.equal(spoken.map(({ text }) => text).join(""), checkIn);

    // A long result is cut short too, however much of it Codex would take.
    yield* ask("handoff-1", "Say it");
    yield* handoffResult(events);
    const results = yield* Queue.clear(appended);
    assert.isTrue(results.every(({ lane, text }) => lane === "speech" && utf8Length(text) <= 500));
    assert.lengthOf(results, 1);
  }).pipe(Effect.scoped),
);

const SCREENSHOT: ChatAttachment = {
  type: "image",
  id: "screenshot-1",
  name: "screenshot.png",
  mimeType: "image/png",
  sizeBytes: 5,
};

it.effect.each([
  { codex: "speaks updates", lanes: ["speech"] },
  { codex: "cannot speak updates", lanes: ["text"] },
])("tells the call what the thread saw in an image when Codex $codex", ({ codex, lanes }) =>
  Effect.gen(function* () {
    const { service, type, appended, script, realtime } = yield* makeHarness;
    if (codex === "cannot speak updates")
      realtime.appendSpeech = () => Effect.fail(codexError("unknown method"));
    script.replies.set("What is wrong here?", [
      { text: `The button overlaps the footer.\n\n\`\`\`css\ngap: 0;\n\`\`\`\n${LONG_ANSWER}` },
    ]);
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    yield* type("What is wrong here?", "ended", [SCREENSHOT]);
    const told = yield* Queue.take(appended);
    assert.deepEqual([told.lane], lanes);
    assert.match(told.text, /^T3 looked at the image shared in the chat\. The button overlaps/);
    assert.notMatch(told.text, /do not read aloud|gap: 0|\{"id"/);
    assert.isTrue(fitsLiveVoiceText(told.text));
    // The call stayed up throughout, and the next turn without an image is only context.
    if (codex === "speaks updates") yield* Queue.clear(appended);
    yield* type("Check the types");
    assert.match((yield* takeContext(appended))[0]!.text, /^\[Context only/);
    assert.notInclude(
      (yield* Queue.clear(events)).map((event) => (event.type === "status" ? event.status : "")),
      "closed",
    );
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
    assert.deepEqual((yield* takeContext(appended, 2)).map(partsOf), [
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
  { turn: "reads", saved: true, answer: "The tests pass.", typedAnswer: false },
  { turn: "declines", saved: true, answer: "Lint is clean.", typedAnswer: true },
] as const)("a voice request keeps its own answer when a typed turn $turn it", (scenario) =>
  Effect.gen(function* () {
    const { conversation, ...harness } = yield* makeHarness;
    const { service, type, holdTurns, appended, script, steered, ask, awaitTurnEnd, answerSteer } =
      harness;
    script.steer = scenario.turn;
    script.replies
      .set("And lint", [{ text: "Lint is clean." }])
      .set("Check the types", [{ text: "The types check." }]);
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, offerSdp });
    const release = yield* holdTurns;
    yield* type("Run the tests", "running");
    yield* ask("handoff-1", "And lint", nativeThreadId, "saved" in scenario);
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
    assert.deepEqual((yield* takeContext(appended, 2)).map(partsOf), [
      scenario.typedAnswer ? turn("Run the tests") : ["Request: Run the tests"],
      turn("Check the types", "The types check."),
    ]);
    // Whichever turn took the request, it is one message, and none of the conversation's own rows.
    assert.deepEqual(
      (yield* conversation).filter(([, text]) => text === "And lint"),
      [["user", "And lint", true]],
    );
  }).pipe(Effect.scoped),
);

it.effect.each(["drops", "refuses"] as const)(
  "a voice request that a running turn %s is reported while that turn still runs",
  (steer) =>
    Effect.gen(function* () {
      const { service, type, holdTurns, appended, script, ask } = yield* makeHarness;
      script.steer = steer;
      const { events } = yield* collect(service);
      const { logged, logging } = handoffLogger();
      yield* service.start({ ...attempt, offerSdp }).pipe(Effect.provide(logging));
      const release = yield* holdTurns;
      yield* type("Run the tests", "running");
      yield* ask("handoff-1", "And lint");
      assert.include(
        yield* asTimePasses("100 millis", handoffResult(events)),
        "T3 did not get to that request",
      );
      assert.include(JSON.stringify(logged), '"status":"cancelled"');
      yield* release;
      assert.deepEqual((yield* takeContext(appended)).map(partsOf), [turn("Run the tests")]);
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
    yield* finishSubagent(
      "check-in-1",
      `Looks good.\n\x60\x60\x60\n${"tool output\n".repeat(40)}\x60\x60\x60`,
    );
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

const switchedTo = (id: ThreadId) => (event: LiveVoiceEvent) =>
  event.type === "switched" && event.threadId === id;

/** The snapshot a call was given, after checking that every piece says what it is. */
const snapshotIn = (
  told: ReadonlyArray<{ lane: string; role?: string | undefined; text: string }>,
) => {
  for (const [index, { lane, role, text }] of told.entries()) {
    assert.deepEqual([lane, role], ["text", "developer"]);
    assert.isAtMost(utf8Length(text), 500);
    assert.isTrue(text.isWellFormed());
    assert.include(text, `[Context only, ${index + 1}/${told.length}: do not read aloud`);
  }
  return told.map(({ text }) => text).join("\n");
};

it.effect("a call moves to a thread and goes on there without a new connection", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    const { service, addThread, appended, ask, counts, emit, script, sent, speak } = harness;
    const markets = yield* addThread("Markets RS", "markets-rs");
    yield* addThread("Fix the fee table", "markets-rs");
    // Long enough for several pieces, with characters a cut could split.
    script.replies.set("Compare the venues", [{ text: "Fees differ. 直した🚀".repeat(60) }]);
    script.replies.set("check the fees", [{ text: "The fees match." }]);
    const { events } = yield* collect(service);
    yield* service.start({ ...attempt, threadId: markets, offerSdp });
    yield* ask("earlier", "Compare the venues", `native:codex:${markets}`);
    yield* handoffResult(events);
    yield* service.stop({ ...attempt, threadId: markets });
    yield* harness.stage.show(markets, { kind: "diff" });

    const release = yield* harness.holdTurns;
    const { callId } = yield* service.start({
      ...attempt,
      offerSdp,
      handoffConfig: handoffConfig("codex", "approval-required"),
    });
    const connected = { ...counts };
    yield* speak("user", "Good morning");
    yield* speak("assistant", "Good morning, what can I do?");
    yield* ask("on-core", "Run the tests");
    yield* takeUntil(events, (event) => event.type === "handoff" && event.phase === "working");
    // Someone goes on talking while the call moves.
    const talking = { type: "transcript", threadId: nativeThreadId, role: "user" } as const;
    yield* emit({ ...talking, text: "One more thing", done: false });
    yield* takeUntil(events, (event) => event.type === "transcript" && !event.done);
    yield* Queue.clear(appended);

    assert.deepEqual(yield* service.switchThread({ threadId, callId, toThreadId: markets }), {
      status: "switched",
      thread: { threadId: markets, title: "Markets RS", project: "markets-rs" },
      contextUpdated: true,
    });
    yield* takeUntil(events, switchedTo(markets));
    const snapshot = snapshotIn(yield* Queue.clear(appended));
    for (const part of [
      "“Markets RS”, project “markets-rs”",
      "replaces what you knew of earlier threads",
      "Request: Compare the venues",
      "Answer: Fees differ.",
      "Pane 1: the diff",
    ])
      assert.include(snapshot, part);
    assert.notInclude(snapshot, "Good morning");

    yield* release;
    const [done] = (yield* takeUntil(
      events,
      (event) => event.type === "handoff" && event.done,
    )).slice(-1);
    assert.deepInclude(done, { type: "handoff", handoffId: "on-core", threadId: markets });
    yield* emit({ ...talking, text: ", check the fees", done: false });
    yield* emit({
      type: "item",
      threadId: nativeThreadId,
      item: { type: "handoff_request", handoff_id: "on-markets", input_transcript: "the fees" },
    });
    yield* emit({ ...talking, text: "One more thing, check the fees", done: true });
    assert.equal(yield* handoffResult(events), "The fees match.");
    assert.deepEqual(
      (yield* Queue.clear(appended)).map(({ lane, text }) => [lane, text]),
      [
        [
          "speech",
          "From the other thread “Voice call”, about the user's request “Run the tests”: The tests pass.",
        ],
        ["speech", "About the user's request “check the fees”: The fees match."],
      ],
    );
    assert.deepEqual(
      sent.map((turn) => [
        turn.threadId,
        // The rest is what was said before it.
        turn.message.text.replace(VOICE_HANDOFF_CONTEXT, "").split("\n").at(-1),
        turn.appThread.runtimeMode,
      ]),
      [
        [markets, "Compare the venues", "full-access"],
        [threadId, "Run the tests", "approval-required"],
        // The settings picked for the other thread are not this one's.
        [markets, "check the fees", "full-access"],
      ],
    );
    assert.deepEqual(yield* harness.spokenOn(threadId), [
      "Good morning",
      "Good morning, what can I do?",
      "One more thing",
    ]);
    assert.deepEqual(yield* harness.spokenOn(markets), []);

    yield* service.configure({
      threadId: markets,
      handoffConfig: { ...handoffConfig("codex", "approval-required"), interactionMode: "plan" },
    });
    yield* ask("configured-markets", "Review the estimate");
    yield* handoffResult(events);
    assert.deepInclude(sent.at(-1)?.appThread, {
      id: markets,
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    assert.deepEqual([counts.starts, counts.stops], [connected.starts, connected.stops]);
    // A client that has not heard of the move ends the call as it knows it.
    assert.deepEqual(yield* service.stop(attempt), { stopped: true });
    assert.equal(counts.stops, connected.stops + 1);
  }).pipe(Effect.scoped),
);

it.effect("a call that moved follows its new thread and outlives the one it left", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    const { service, addThread, appended, finishSubagent, orchestrator, type } = harness;
    const markets = yield* addThread("Markets RS", "markets-rs");
    const { callId } = yield* service.start({ ...attempt, offerSdp });
    const twice = service.switchThread({ threadId, callId, toThreadId: markets });
    const results = yield* Effect.all([twice, twice], { concurrency: 2 });
    assert.sameMembers(
      results.map(({ status }) => status),
      ["switched", "already-there"],
    );
    snapshotIn(yield* Queue.clear(appended));
    yield* type("Format the code");
    yield* finishSubagent("late-subagent");
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive"),
      threadId,
    });
    yield* harness.drain;
    yield* TestClock.adjust("3 minutes");
    assert.isTrue(yield* harness.sessions.isLive(voiceSessionId));
    assert.notInclude(harness.unloaded, voiceSessionId);
    assert.lengthOf(yield* Queue.clear(appended), 0);
    yield* service.sendText({ threadId: markets, text: "Still there?" });
    assert.deepEqual(yield* harness.spokenOn(markets), ["Still there?"]);
  }).pipe(Effect.scoped),
);

it.effect("a call stays where it is unless the thread can take it", () =>
  Effect.gen(function* () {
    const { service, addThread, appended, orchestrator } = yield* makeHarness;
    const venues = yield* addThread("Compare venues", "markets-rs");
    const old = yield* addThread("Archived work", "markets-rs");
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive"),
      threadId: old,
    });
    const { callId } = yield* service.start({ ...attempt, offerSdp });
    yield* service.start({ ...secondAttempt, threadId: venues, offerSdp });
    yield* Queue.clear(appended);
    // Without an id it goes back, and this call has not moved yet.
    for (const target of [{}, { toThreadId: old }])
      assert.deepEqual(yield* service.switchThread({ threadId, callId, ...target }), {
        status: "not-found",
      });
    assert.equal(
      (yield* service.switchThread({ threadId, callId, toThreadId: threadId })).status,
      "already-there",
    );
    assert.match(
      (yield* Effect.flip(service.switchThread({ threadId, callId, toThreadId: venues }))).message,
      /call of its own/,
    );
    assert.match(
      (yield* Effect.flip(service.switchThread({ threadId, callId: "ended", toThreadId: venues })))
        .message,
      /no live call/,
    );
    assert.lengthOf(yield* Queue.clear(appended), 0);
    const { snapshot } = yield* collect(service);
    assert.sameMembers(
      snapshot.type === "snapshot" ? snapshot.calls.map((call) => call.threadId) : [],
      [threadId, venues],
    );
  }).pipe(Effect.scoped),
);

it.effect("tells a call anew what its thread is about, and says when Codex did not take it", () =>
  Effect.gen(function* () {
    const { service, appended, realtime, stage, type } = yield* makeHarness;
    const { callId } = yield* service.start({ ...attempt, offerSdp });
    yield* type("Run the tests");
    yield* Queue.take(appended);
    yield* stage.show(threadId, { kind: "diff" });
    const thread = { threadId, title: "Voice call", project: null };
    assert.deepEqual(yield* service.refreshContext({ threadId, callId }), {
      thread,
      contextUpdated: true,
    });
    const snapshot = snapshotIn(yield* Queue.clear(appended));
    assert.include(snapshot, "Fresh snapshot of the active thread: “Voice call”");
    assert.include(snapshot, "Answer: The tests pass.");
    assert.include(snapshot, "Pane 1: the diff");
    realtime.appendText = () => Effect.fail(codexError("too long"));
    assert.deepEqual(yield* service.refreshContext({ threadId, callId }), {
      thread,
      contextUpdated: false,
    });
  }).pipe(Effect.scoped),
);

/** The threads that have a call, with its id. */
const callsIn = (snapshot: LiveVoiceEvent) =>
  snapshot.type === "snapshot" ? snapshot.calls.map((call) => [call.threadId, call.callId]) : [];

it.effect("a typed message that waited while the call moved is not said on the new thread", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    const { service, addThread, appended, script, spokenOn } = harness;
    const markets = yield* addThread("Markets RS", "markets-rs");
    const { callId } = yield* service.start({ ...attempt, offerSdp });
    script.beforeTyped = service
      .switchThread({ threadId, callId, toThreadId: markets })
      .pipe(Effect.orDie, Effect.asVoid);
    const refused = yield* Effect.flip(service.sendText({ threadId, text: "Use port 4000" }));
    assert.match(refused.message, /moved to another thread/);
    snapshotIn(yield* Queue.clear(appended));
    assert.deepEqual(yield* spokenOn(threadId), []);
    assert.deepEqual(yield* spokenOn(markets), []);
  }).pipe(Effect.scoped),
);

it.effect("a turn moves the call that asked for it, never a newer one on its thread", () =>
  Effect.gen(function* () {
    const { service, addThread, ask, holdTurns, orchestrator } = yield* makeHarness;
    const markets = yield* addThread("Markets RS", "markets-rs");
    const venues = yield* addThread("Compare venues", "markets-rs");
    const { events } = yield* collect(service);
    const release = yield* holdTurns;
    const first = yield* service.start({ ...attempt, offerSdp });
    yield* ask("on-core", "Find the venues thread and go on there");
    yield* takeUntil(events, (event) => event.type === "handoff" && event.phase === "working");
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    const runId = runs[0]!.id;
    yield* service.switchThread({ threadId, callId: first.callId, toThreadId: markets });
    const second = yield* service.start({ ...secondAttempt, offerSdp });

    assert.equal(
      (yield* service.switchThread({ threadId, runId, toThreadId: venues })).status,
      "switched",
    );
    assert.sameDeepMembers(callsIn((yield* collect(service)).snapshot), [
      [venues, first.callId],
      [threadId, second.callId],
    ]);
    // Without the call that asked, there is nothing for the turn to move.
    yield* service.stop(attempt);
    yield* Effect.flip(service.switchThread({ threadId, runId, toThreadId: markets }));
    yield* Effect.flip(service.refreshContext({ threadId, runId }));
    assert.deepEqual(callsIn((yield* collect(service)).snapshot), [[threadId, second.callId]]);
    yield* release;
  }).pipe(Effect.scoped),
);

it.effect.each(["is still up", "has closed"] as const)(
  "a client that missed the move rejoins where its call went when that call %s",
  (state) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      const { service, addThread, appended, ask, counts, emit, orchestrator } = harness;
      const markets = yield* addThread("Markets RS", "markets-rs");
      const { events } = yield* collect(service);
      const release = yield* harness.holdTurns;
      const first = yield* service.start({ ...attempt, offerSdp });
      yield* ask("on-core", "Run the tests");
      yield* takeUntil(events, (event) => event.type === "handoff" && event.phase === "working");
      yield* service.switchThread({ threadId, callId: first.callId, toThreadId: markets });
      if (state === "has closed") {
        yield* TestClock.adjust("40 minutes");
        yield* emit({ type: "closed", threadId: nativeThreadId, reason: "transport_closed" });
        yield* takeUntil(events, (event) => event.type === "status" && event.status === "closed");
      }
      yield* Queue.clear(appended);
      const second = yield* service.start({
        ...secondAttempt,
        offerSdp,
        rejoinOf: first.callId,
        handoffConfig: handoffConfig("claude", "approval-required"),
      });
      assert.deepEqual(callsIn((yield* collect(service)).snapshot), [[markets, second.callId]]);
      assert.equal(counts.stops, state === "is still up" ? 1 : 0);
      // What the lost call was waiting for is still said, and the other thread's settings stay there.
      if (state === "is still up") {
        yield* release;
        assert.match((yield* Queue.take(appended)).text, /^From the other thread “Voice call”/);
      }
      yield* ask("on-markets", "Check the fees", `native:codex:${markets}`);
      yield* takeUntil(
        events,
        (event) =>
          event.type === "handoff" && event.handoffId === "on-markets" && event.phase === "working",
      );
      const { runs, thread } = yield* orchestrator.getThreadProjection(markets);
      assert.deepEqual(
        [...runs.map((run) => run.modelSelection.instanceId as string), thread.runtimeMode],
        ["codex", "full-access"],
      );
    }).pipe(Effect.scoped),
);

it.effect("a call does not move to a thread archived while its context is read", () =>
  Effect.gen(function* () {
    const { service, addThread, appended, orchestrator, script } = yield* makeHarness;
    const markets = yield* addThread("Markets RS", "markets-rs");
    const { callId } = yield* service.start({ ...attempt, offerSdp });
    script.afterHistoryRead = orchestrator
      .dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive"),
        threadId: markets,
      })
      .pipe(Effect.orDie, Effect.asVoid);
    const refused = yield* Effect.flip(
      service.switchThread({ threadId, callId, toThreadId: markets }),
    );
    assert.match(refused.message, /archived/);
    assert.lengthOf(yield* Queue.clear(appended), 0);
    assert.deepEqual(callsIn((yield* collect(service)).snapshot), [[threadId, callId]]);
  }).pipe(Effect.scoped),
);

it.effect("a turn an ended call asked for has no say over the call that follows it", () =>
  Effect.gen(function* () {
    const { service, addThread, appended, ask, holdTurns, orchestrator } = yield* makeHarness;
    const markets = yield* addThread("Markets RS", "markets-rs");
    const { events } = yield* collect(service);
    const release = yield* holdTurns;
    yield* service.start({ ...attempt, offerSdp });
    yield* ask("on-core", "Run the tests");
    yield* takeUntil(events, (event) => event.type === "handoff" && event.phase === "working");
    yield* service.stop(attempt);
    const second = yield* service.start({ ...secondAttempt, offerSdp });
    const runId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;
    yield* Effect.flip(service.switchThread({ threadId, runId, toThreadId: markets }));
    yield* Effect.flip(service.refreshContext({ threadId, runId }));
    assert.deepEqual(callsIn((yield* collect(service)).snapshot), [[threadId, second.callId]]);
    assert.lengthOf(yield* Queue.clear(appended), 0);
    // It still says what the turn comes to.
    yield* release;
    assert.include((yield* Queue.take(appended)).text, "The tests pass.");
  }).pipe(Effect.scoped),
);

it.effect("a turn that one call asked for twice still moves that call", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    const { service, addThread, ask, holdTurns, orchestrator, steered, type } = harness;
    const markets = yield* addThread("Markets RS", "markets-rs");
    const release = yield* holdTurns;
    const { callId } = yield* service.start({ ...attempt, offerSdp });
    yield* type("Format the code", "running");
    yield* ask("first", "Run the tests");
    yield* Queue.take(steered);
    yield* ask("second", "Find the markets thread and go on there");
    yield* Queue.take(steered);
    const { runs, turnItems } = yield* orchestrator.getThreadProjection(threadId);
    const runId = runs[0]!.id;
    assert.lengthOf(
      turnItems.filter((item) => item.type === "user_message" && item.runId === runId),
      3,
    );
    yield* service.switchThread({ threadId, runId, toThreadId: markets });
    assert.deepEqual(callsIn((yield* collect(service)).snapshot), [[markets, callId]]);
    yield* release;
  }).pipe(Effect.scoped),
);

it.effect.each(["its own recovery", "another device"] as const)(
  "never rejoins on the thread a call left while %s is on the one it went to",
  (occupant) =>
    Effect.gen(function* () {
      const { service, addThread, emit } = yield* makeHarness;
      const markets = yield* addThread("Markets RS", "markets-rs");
      const { events } = yield* collect(service);
      const lost = yield* service.start({ ...attempt, offerSdp });
      yield* service.switchThread({ threadId, callId: lost.callId, toThreadId: markets });
      yield* emit({ type: "closed", threadId: nativeThreadId, reason: "transport_closed" });
      yield* takeUntil(events, (event) => event.type === "status" && event.status === "closed");
      const rejoin = { threadId, offerSdp, rejoinOf: lost.callId };
      const current = yield* service.start(
        occupant === "another device"
          ? { ...secondAttempt, threadId: markets, offerSdp }
          : { ...secondAttempt, ...rejoin },
      );
      // The client's own recovery stays known however long it lasts.
      if (occupant === "its own recovery") yield* TestClock.adjust("40 minutes");
      const attemptId = "0b6f3f0e-4a43-4a7c-8a51-6b1c3c1f7f10";
      const refused = yield* Effect.flip(service.start({ ...rejoin, attemptId }));
      assert.match(refused.message, /on a call on another device/);
      assert.deepEqual(callsIn((yield* collect(service)).snapshot), [[markets, current.callId]]);
    }).pipe(Effect.scoped),
);

const walkthrough = [
  {
    say: "Requests enter the gateway and fan out to three workers.",
    stage: {
      show: { kind: "diagram", title: "Flow", source: "graph TD; A[Gateway]-->B[Workers]" },
    },
  },
  {
    say: "The workers are where every private secret gets checked.",
    stage: { show: { kind: "diagram", title: "Flow", highlightNodes: ["B"] } },
  },
  {
    say: "This function is the one that does the checking.",
    stage: {
      show: [
        { kind: "diagram", title: "Flow", highlightNodes: ["A", "B"], pane: 1 },
        { kind: "file", path: "src/secret-check.ts", startLine: 4, endLine: 9, pane: "new" },
      ],
      layout: { layout: "stage", scale: 1.5 },
      focus: { pane: 1 },
    },
  },
] satisfies ReadonlyArray<LiveVoiceCue>;

/** A call on a thread of a project, and the log of each step a presentation has ended. */
const makePresentation = Effect.fnUntraced(function* (withCall = true) {
  const harness = yield* makeHarness;
  const { appended, emit, service, stage } = harness;
  const steps = yield* Queue.unbounded<Record<string, unknown>>();
  const logging = Logger.layer([
    Logger.make(({ message }) => {
      if (Array.isArray(message) && message[0] === "live_voice.presentation.step")
        Queue.offerUnsafe(steps, message[1]);
    }),
  ]);
  const thread = yield* harness.addThread("Markets RS", "markets-rs");
  const { events } = yield* collect(service);
  const connect = Effect.gen(function* () {
    const started = yield* service.start({ ...attempt, offerSdp });
    yield* service.switchThread({ threadId, callId: started.callId, toThreadId: thread });
    yield* takeUntil(events, (event) => event.type === "switched");
    yield* Queue.clear(appended);
    return started.callId;
  });
  const callId = withCall ? yield* connect : "";
  return {
    ...harness,
    thread,
    events,
    steps,
    callId,
    connect,
    present: (input: Partial<Parameters<typeof service.present>[0]> = {}) =>
      service.present({ threadId: thread, runId: null, ...input }).pipe(Effect.provide(logging)),
    /** Stops the next change of the Stage before it is made. */
    holdStage: Effect.gen(function* () {
      const [reached, gate] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      harness.script.beforeStage = Deferred.succeed(reached, undefined).pipe(
        Effect.andThen(Deferred.await(gate)),
      );
      return {
        reached: Deferred.await(reached),
        release: Deferred.succeed(gate, undefined).pipe(Effect.asVoid),
      };
    }),
    /** Has the next speech given to the call take until `release` to be given up. */
    holdSpeechStop: Effect.gen(function* () {
      const [stopping, gate] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      const appendSpeech = harness.realtime.appendSpeech!;
      harness.realtime.appendSpeech = (input) => {
        harness.realtime.appendSpeech = appendSpeech;
        return appendSpeech(input).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            Deferred.succeed(stopping, undefined).pipe(Effect.andThen(Deferred.await(gate))),
          ),
        );
      };
      return {
        stopping: Deferred.await(stopping),
        release: Deferred.succeed(gate, undefined).pipe(Effect.asVoid),
      };
    }),
    /** What the call is told to say next. */
    told: Effect.map(Queue.take(appended), ({ text }) => text),
    /** The call says part of something, and has not finished. */
    begins: Effect.fnUntraced(function* (text: string) {
      yield* emit({
        type: "transcript",
        threadId: nativeThreadId,
        role: "assistant",
        text,
        done: false,
      });
      yield* takeUntil(events, (event) => event.type === "transcript" && event.text === text);
    }),
    /** What the thread shows as said, from the top down. */
    chat: Effect.map(harness.orchestrator.getThreadProjection(thread), ({ turnItems }) =>
      turnItems
        .toSorted((left, right) => left.ordinal - right.ordinal)
        .flatMap((item) =>
          item.type === "user_message" || item.type === "assistant_message" ? [item.text] : [],
        ),
    ),
    /** What the presentation highlights now, wherever that is. */
    lit: Effect.map(stage.get(thread), ({ panes }) =>
      panes
        .flatMap(({ items }) => items)
        .flatMap((item) =>
          item.kind === "diagram"
            ? (item.highlightNodes ?? [])
            : item.kind === "file" && item.highlight
              ? [`L${item.highlight.startLine}`]
              : [],
        ),
    ),
    shown: Effect.map(stage.get(thread), ({ activePane, layout, panes }) => ({
      layout,
      activePane,
      items: panes.map(({ activeItemId, items }) => items.find(({ id }) => id === activeItemId)),
    })),
    /** Asks for work by voice, and resolves to its run once the agent has it. */
    askAgent: Effect.fnUntraced(function* (handoffId: string, request: string) {
      const afterSequence = yield* harness.eventSink.latestSequence({ threadId: thread });
      yield* harness.ask(handoffId, request, nativeThreadId, true);
      yield* harness.eventSink.stream({ threadId: thread, afterSequence }).pipe(
        Stream.takeUntil(
          ({ event }) =>
            event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.runDrain,
      );
      return (yield* harness.orchestrator.getThreadProjection(thread)).runs.at(-1)!.id;
    }),
  };
});

it.effect("a presentation shows and says each step only once the one before it was said", () =>
  Effect.gen(function* () {
    const { appended, begins, events, present, shown, speak, stage, steps, thread, told } =
      yield* makePresentation();
    yield* begins("The build is green.");
    assert.deepInclude(yield* present({ steps: walkthrough }), {
      status: "presenting",
      totalSteps: 3,
    });
    yield* TestClock.adjust("2 seconds");
    assert.lengthOf((yield* shown).items, 0);
    assert.equal(yield* Queue.size(appended), 0);
    yield* speak("assistant", "");
    yield* takeUntil(events, (event) => event.type === "transcript" && event.done);
    assert.equal(yield* told, walkthrough[0]!.say);
    const isWaiting = Effect.gen(function* () {
      yield* TestClock.adjust("2 seconds");
      assert.equal(yield* Queue.size(appended), 0);
      assert.equal(yield* Queue.size(steps), 0);
      const { items } = yield* shown;
      assert.lengthOf(items, 1);
      assert.deepInclude(items[0], { kind: "diagram", title: "Flow" });
      assert.notProperty(items[0], "highlightNodes");
    });
    yield* isWaiting;
    // Something else it still had to say, and an "okay" that cut the step in two, are not its end.
    yield* speak("assistant", "One moment while I open that.");
    yield* takeUntil(events, (event) => event.type === "transcript" && event.done);
    yield* isWaiting;
    yield* begins("Requests enter the gateway");
    yield* isWaiting;
    yield* speak("assistant", "");
    yield* speak("user", "Okay.");
    yield* takeUntil(events, (event) => event.type === "transcript" && event.role === "user");
    yield* isWaiting;
    yield* speak("assistant", " and fan out to three workers.");
    assert.equal(yield* told, walkthrough[1]!.say);
    assert.deepInclude(yield* Queue.take(steps), {
      stepIndex: 0,
      waitReason: "reply_done",
      outcome: "completed",
    });
    assert.deepInclude((yield* shown).items[0], { kind: "diagram", highlightNodes: ["B"] });

    // In its own words, it is over once nothing follows.
    yield* speak("assistant", "Workers check secrets.");
    yield* takeUntil(events, (event) => event.type === "transcript" && event.done);
    yield* TestClock.adjust("2 seconds");
    assert.equal(yield* Queue.size(appended), 0);
    yield* TestClock.adjust("1 second");
    assert.equal(yield* told, walkthrough[2]!.say);
    assert.deepInclude(yield* Queue.take(steps), { stepIndex: 1, waitReason: "reply_quiet" });
    const { items, ...arranged } = yield* shown;
    assert.deepEqual(arranged, { layout: "stage", activePane: 1 });
    assert.deepInclude(items[0], { kind: "diagram", highlightNodes: ["A", "B"] });
    assert.deepInclude(items[1], {
      kind: "file",
      path: "src/secret-check.ts",
      highlight: { startLine: 4, endLine: 9 },
    });
    // The user looks closer at the other pane, which takes nothing away from the presentation.
    const { revision } = yield* stage.get(thread);
    yield* stage.syncFromClient(thread, { baseRevision: revision, activePane: 2, scale: 1.75 });
    yield* speak("assistant", walkthrough[2]!.say);
    assert.deepInclude(yield* Queue.take(steps), { stepIndex: 2, outcome: "completed" });
    yield* Effect.flip(present({ resume: true }));
  }).pipe(Effect.scoped),
);

it.effect.each([
  ["barge_in", "the user talks"],
  ["barge_in", "the client hears them talk over it"],
  ["new_request", "the user asks for something"],
  ["new_request", "the user types"],
  ["held", "the call is held"],
  ["stage_changed", "the user arranges the Stage"],
  ["replaced", "another presentation replaces it"],
  ["thread_switched", "the call moves"],
  ["call_ended", "the user ends the call"],
  ["call_ended", "the provider ends the call"],
] as const)("a presentation stops at once (%s) when %s", ([reason, how]) =>
  Effect.gen(function* () {
    const harness = yield* makePresentation();
    const { appended, callId, chat, emit, lit, present, service, speak, stage, steps } = harness;
    const { starts, thread, told } = harness;
    let callOn = nativeThreadId;
    yield* present({ steps: walkthrough });
    yield* told;
    yield* speak("assistant", walkthrough[0]!.say);
    yield* told;
    yield* Queue.take(steps);
    assert.deepEqual(yield* lit, ["B"]);
    const report = (listening: "held" | "interrupted" | "live") =>
      service.reportTiming({ attemptId, listening });
    const other = { say: "Something else entirely." };
    yield* {
      "the user talks": speak("user", "Wait, what does that do?"),
      "the client hears them talk over it": report("interrupted"),
      "the user asks for something": emit({
        type: "item",
        threadId: nativeThreadId,
        item: {
          type: "handoff_request",
          handoff_id: "question",
          input_transcript: "What does that do?",
        },
      }),
      "the user types": service.sendText({ threadId: thread, text: "What does that do?" }),
      "the call is held": report("held"),
      "the user arranges the Stage": Effect.flatMap(stage.get(thread), ({ revision }) =>
        stage.syncFromClient(thread, { baseRevision: revision, layout: "chat" }),
      ),
      "another presentation replaces it": present({ steps: [other] }),
      "the call moves": service.switchThread({ threadId: thread, callId, toThreadId: threadId }),
      "the user ends the call": service.stop(attempt),
      "the provider ends the call": emit({
        type: "closed",
        threadId: nativeThreadId,
        reason: "transport_closed",
      }),
    }[how];
    assert.deepInclude(yield* Queue.take(steps), {
      stepIndex: 1,
      totalSteps: 3,
      outcome: "interrupted",
      waitReason: reason,
    });
    const heard = walkthrough[0]!.say;
    assert.include(yield* chat, `${heard}\n\n*Stopped after step 1 of 3.*`);
    assert.deepEqual(yield* lit, []);
    const { revision } = yield* stage.get(thread);
    if (reason === "thread_switched") {
      // It was for the other thread.
      yield* Effect.flip(present({ resume: true, threadId }));
      return;
    }
    if (reason === "replaced") {
      assert.equal(yield* told, other.say);
      yield* speak("assistant", other.say);
      assert.deepInclude(yield* Queue.take(steps), { stepIndex: 0, totalSteps: 1 });
      yield* Effect.flip(present({ resume: true }));
      return;
    }
    if (reason === "held") {
      assert.deepInclude(yield* present({ resume: true }), { status: "paused", totalSteps: 2 });
      yield* report("live");
    }
    if (reason === "call_ended") {
      yield* service.start({ ...secondAttempt, threadId: thread, offerSdp });
      callOn = starts.at(-1)!.providerThreadId;
    }
    if (reason === "new_request") yield* told;
    yield* speak("assistant", "Sure, it checks them.", callOn);
    yield* TestClock.adjust("3 minutes");
    assert.equal(yield* Queue.size(appended), 0);
    assert.equal((yield* stage.get(thread)).revision, revision);

    // It goes on with the step that was cut off, and repeats none that was heard.
    assert.deepInclude(yield* present({ resume: true }), { status: "presenting", totalSteps: 2 });
    for (const [index, { say }] of walkthrough.entries()) {
      if (index === 0) continue;
      assert.equal(yield* told, say);
      assert.include(yield* lit, "B");
      yield* speak("assistant", say, callOn);
      assert.deepInclude(yield* Queue.take(steps), { stepIndex: index, outcome: "completed" });
    }
    assert.deepEqual(yield* lit, []);
    const said = walkthrough.map(({ say }) => say);
    const isOfStep = (text: string) => /gateway|secret|function|Stopped/.test(text);
    assert.deepEqual((yield* chat).filter(isOfStep), said);
  }).pipe(Effect.scoped),
);

it.effect("keeps a step that was cut off in one row, also when it is said again", () =>
  Effect.gen(function* () {
    const { askAgent, begins, chat, emit, events, holdTurns, present, sent, speak, steps, told } =
      yield* makePresentation();
    const [first, second] = walkthrough.map(({ say }) => say);
    yield* present({ steps: walkthrough.slice(0, 2) });
    yield* told;
    // An "okay" ends the reply, and Codex goes on with it.
    yield* speak("assistant", "Requests enter the gateway");
    yield* speak("user", "Okay.");
    yield* begins(" and fan out to");
    yield* begins(" th");
    const cut = "Requests enter the gateway and fan out to th\n\n*Stopped during step 1 of 2.*";
    const release = yield* holdTurns;
    const runId = yield* askAgent("why", "Why do they fan out?");
    assert.deepInclude(yield* Queue.take(steps), { stepIndex: 0, outcome: "interrupted" });
    assert.deepEqual(yield* chat, [cut, "Okay.", "Why do they fan out?"]);
    const note = "[Your presentation stopped during step 1 of 2,";
    assert.include(sent.at(-1)!.message.text, note);
    // Its end comes after the request, and the answer has words of the step too.
    const cutOff = { type: "transcript", threadId: nativeThreadId, role: "assistant" } as const;
    yield* emit({ ...cutOff, text: " and fan out to th", done: true });
    const answer = "Three workers share the requests of the gateway.";
    yield* speak("assistant", answer);
    yield* takeUntil(
      events,
      (event) => event.type === "transcript" && event.done && event.text === answer,
    );
    assert.deepEqual(yield* chat, [cut, "Okay.", "Why do they fan out?", answer]);

    yield* present({ resume: true, runId });
    yield* told;
    yield* speak("assistant", first!);
    yield* told;
    yield* speak("assistant", second!);
    assert.deepInclude(yield* Queue.take(steps), { stepIndex: 0, outcome: "completed" });
    assert.deepInclude(yield* Queue.take(steps), { stepIndex: 1, outcome: "completed" });
    assert.deepEqual(yield* chat, [first, "Okay.", "Why do they fan out?", answer, second]);
    yield* release;
  }).pipe(Effect.scoped),
);

it.effect("keeps each step in a row of its own, however the words of the call go on", () =>
  Effect.gen(function* () {
    const { begins, chat, emit, events, present, service, speak, steps, told } =
      yield* makePresentation();
    const first = "Requests enter the gateway.";
    const second = "and then the worker checks the token.";
    const third = "Its answer goes to three databases.";
    yield* present({ steps: [first, second, third].map((say) => ({ say })) });
    yield* told;
    yield* speak("assistant", first);
    yield* told;
    const filler = "One moment, please.";
    yield* speak("assistant", filler);
    yield* speak("assistant", second);
    yield* told;
    // Not even its first word is whole.
    yield* begins("It");
    yield* service.reportTiming({ attemptId, listening: "interrupted" });
    const cut = "It\n\n*Stopped during step 3 of 3.*";
    const before = [first, filler, second];
    assert.deepEqual(yield* chat, [...before, cut]);
    yield* Queue.clear(steps);
    // The reply ends only then, and with little that is about the step.
    const said = "It, well, let me say this first, is one of the things that";
    const spoken = { type: "transcript", threadId: nativeThreadId, role: "assistant" } as const;
    yield* emit({ ...spoken, text: said, done: true });
    yield* takeUntil(events, (event) => event.type === "transcript" && event.text === said);
    assert.deepEqual(yield* chat, [...before, cut.replace("It", said)]);
    yield* present({ resume: true });
    yield* told;
    yield* speak("assistant", third);
    yield* Queue.take(steps);
    // The whole step counts, also when the cut one had more words.
    assert.deepEqual(yield* chat, [...before, third]);
  }).pipe(Effect.scoped),
);

it.effect.each(["the Stage", "Codex"] as const)(
  "puts a step above the question that stopped it, however slowly %s lets go",
  (what) =>
    Effect.gen(function* () {
      const harness = yield* makePresentation();
      const { askAgent, begins, chat, present, service, stage, thread, told } = harness;
      const releaseTurn = yield* harness.holdTurns;
      yield* stage.show(thread, { kind: "diagram", title: "Flow", source: "graph TD; A-->B" });
      const speech = what === "Codex" ? yield* harness.holdSpeechStop : undefined;
      yield* present({ steps: walkthrough.slice(1) });
      yield* told;
      yield* begins("The workers are where");
      const clearing = what === "Codex" ? undefined : yield* harness.holdStage;
      yield* Effect.addFinalizer(() => (speech ?? clearing!).release);
      const stopping = yield* service
        .reportTiming({ attemptId, listening: "interrupted" })
        .pipe(Effect.forkScoped);
      yield* speech?.stopping ?? clearing!.reached;
      yield* askAgent("where", "Where exactly?");
      const rows = ["The workers are where\n\n*Stopped during step 1 of 2.*", "Where exactly?"];
      assert.deepEqual(yield* chat, rows);
      yield* (speech ?? clearing!).release;
      yield* Fiber.join(stopping);
      assert.deepEqual(yield* chat, rows);
      yield* releaseTurn;
    }).pipe(Effect.scoped),
);

it.effect("tells one request where the presentation stopped, or the next if that fails", () =>
  Effect.gen(function* () {
    const { ask, askAgent, begins, events, present, script, sent, told } =
      yield* makePresentation();
    const notes = () =>
      sent
        .filter(({ message }) => message.text.includes("Your presentation stopped"))
        .map(({ message }) => message.text.replace(VOICE_HANDOFF_CONTEXT, "").split("\n").at(-1));
    const sending = yield* Deferred.make<void>();
    const send = yield* Deferred.make<void>();
    const isDone = (handoffId: string) =>
      takeUntil(
        events,
        (event) => event.type === "handoff" && event.handoffId === handoffId && event.done,
      );
    yield* present({ steps: walkthrough });
    yield* told;
    yield* begins("Requests enter the gateway");
    script.beforeDispatch = Deferred.succeed(sending, undefined).pipe(
      Effect.andThen(Deferred.await(send)),
    );
    yield* ask("first", "Why three workers?", nativeThreadId, true);
    yield* Deferred.await(sending);
    script.beforeDispatch = Effect.void;
    yield* askAgent("second", "What did the tests show?");
    yield* isDone("second");
    assert.deepEqual(notes(), []);
    yield* Deferred.succeed(send, undefined);
    yield* isDone("first");
    assert.deepEqual(notes(), ["Why three workers?"]);

    // One that never reaches the agent leaves it to the next.
    yield* present({ resume: true });
    yield* begins("Requests enter the gateway");
    script.beforeDispatch = Effect.die("lost");
    yield* ask("lost", "Who runs them?", nativeThreadId, true);
    yield* isDone("lost");
    script.beforeDispatch = Effect.void;
    yield* askAgent("again", "Who runs them, again?");
    yield* isDone("again");
    assert.deepEqual(notes(), ["Why three workers?", "Who runs them, again?"]);
  }).pipe(Effect.scoped),
);

it.effect("leaves a step on its thread when the call moves in the middle of it", () =>
  Effect.gen(function* () {
    const { begins, callId, chat, conversation, emit, events, present, service, thread, told } =
      yield* makePresentation();
    yield* present({ steps: walkthrough });
    yield* told;
    yield* begins("Requests enter the gateway");
    yield* service.switchThread({ threadId: thread, callId, toThreadId: threadId });
    const cut = "Requests enter the gateway\n\n*Stopped during step 1 of 3.*";
    assert.deepEqual(yield* chat, [cut]);
    // Codex goes on with it for a moment, which is said on the other thread.
    yield* begins(" and fan out to three workers.");
    const { say } = walkthrough[0]!;
    const spoken = { type: "transcript", threadId: nativeThreadId, role: "assistant" } as const;
    yield* emit({ ...spoken, text: say, done: true });
    yield* takeUntil(events, (event) => event.type === "transcript" && event.done);
    assert.deepEqual(yield* chat, [cut]);
    assert.deepEqual(yield* conversation, [["assistant", "and fan out to three workers.", false]]);
  }).pipe(Effect.scoped),
);

it.effect("tells the agent of the presentation the user interrupted, whose turn resumes it", () =>
  Effect.gen(function* () {
    const { askAgent, holdTurns, present, sent, speak, steps, told } = yield* makePresentation();
    yield* present({ steps: walkthrough });
    yield* told;
    yield* speak("assistant", walkthrough[0]!.say);
    yield* told;
    const release = yield* holdTurns;
    const runId = yield* askAgent("go-on", "Keep going");
    assert.match(
      sent.at(-1)!.message.text,
      /^\[Your presentation stopped after step 1 of 3, .* t3_live_voice_present\(\{ resume: true \}\)\.\]\n/,
    );
    // Its own turn adds a step. That alone does not talk over the user.
    const more = { say: "That is all there is to it." };
    assert.deepInclude(yield* present({ steps: [more], mode: "append", runId }), {
      status: "paused",
      totalSteps: 3,
    });
    yield* present({ resume: true, runId });
    for (const { say } of [...walkthrough.slice(1), more]) {
      assert.equal(yield* told, say);
      yield* speak("assistant", say);
    }
    yield* Queue.take(steps);
    yield* release;
  }).pipe(Effect.scoped),
);

it.effect("hanging up cancels a resume before it can take the thread lock", () =>
  Effect.gen(function* () {
    const { ask, connect, events, means, present, service, stage } = yield* makePresentation(false);
    yield* present({ steps: [{ say: "This was prepared earlier." }] });
    yield* connect;
    const resuming = yield* Deferred.make<void>();
    const proceed = yield* Deferred.make<void>();
    const { get } = stage;
    using reads = vi.spyOn(stage, "get");
    yield* means(() => {
      // Pause the resume after Decisions answers, before it finds the call.
      reads.mockImplementationOnce((id) =>
        Deferred.succeed(resuming, undefined).pipe(
          Effect.andThen(Deferred.await(proceed)),
          Effect.andThen(get(id)),
        ),
      );
      return { viewport_action: "resume_presentation" };
    });
    yield* ask("resume", "Continue.", nativeThreadId, true);
    yield* Deferred.await(resuming);
    const stopping = yield* service.stop(attempt).pipe(Effect.forkChild);
    yield* takeUntil(events, (event) => event.type === "status" && event.status === "stopping");
    yield* Deferred.succeed(proceed, undefined);
    assert.isTrue((yield* Fiber.join(stopping)).stopped);
  }).pipe(Effect.scoped),
);

it.effect("a late resume cannot speak over a newer question", () =>
  Effect.gen(function* () {
    const { ask, connect, events, means, openai, present, sent } = yield* makePresentation(false);
    yield* present({ steps: [{ say: "This was prepared earlier." }] });
    yield* connect;
    yield* means(() => ({ work: 1 }));
    const deciding = yield* Deferred.make<void>();
    const proceed = yield* Deferred.make<void>();
    const { reply } = openai;
    openai.reply = (request) => {
      openai.reply = reply;
      return Deferred.succeed(deciding, undefined).pipe(
        Effect.andThen(Deferred.await(proceed)),
        Effect.as(answerDecisions(request, { viewport_action: "resume_presentation" })),
      );
    };
    yield* ask("resume", "Continue.", nativeThreadId, true);
    yield* Deferred.await(deciding);
    yield* ask("work", "Wait, why did the build fail?", nativeThreadId, true);
    yield* handoffResult(events);
    yield* Deferred.succeed(proceed, undefined);
    yield* handoffResult(events);
    assert.lengthOf(sent, 2);
  }).pipe(Effect.scoped),
);

it.effect("resumes waiting steps directly and sends a later continue to the agent", () =>
  Effect.gen(function* () {
    const { ask, connect, events, means, present, sent, speak, told } =
      yield* makePresentation(false);
    yield* present({ steps: [{ say: "This was prepared earlier." }] });
    yield* connect;
    yield* means(() => ({ viewport_action: "resume_presentation" }));
    yield* ask("resume", "Continue.", nativeThreadId, true);
    assert.equal(yield* told, "This was prepared earlier.");
    assert.lengthOf(sent, 0);
    yield* speak("assistant", "This was prepared earlier.");
    yield* handoffResult(events);
    yield* TestClock.adjust(0);
    yield* ask("work", "Go on.", nativeThreadId, true);
    yield* handoffResult(events);
    assert.lengthOf(sent, 1);
    assert.include(sent[0]!.message.text, "Resumed the presentation.");
  }).pipe(Effect.scoped),
);

it.effect("tells one request what the steps of a presentation could not show", () =>
  Effect.gen(function* () {
    const { askAgent, events, present, sent, speak, steps, told } = yield* makePresentation();
    const [first, second] = walkthrough;
    // There is no diagram yet whose nodes could light up.
    yield* present({ steps: [second!, first!] });
    for (const { say } of [second!, first!]) {
      assert.equal(yield* told, say);
      yield* speak("assistant", say);
      yield* Queue.take(steps);
    }
    for (const isTold of [true, false]) {
      yield* askAgent(`ask-${isTold}`, "What is next?");
      yield* handoffResult(events);
      const { text } = sent.at(-1)!.message;
      assert.equal(/Step 1: A diagram needs `source`/.test(text), isTold);
      assert.notInclude(text, "Step 2");
      assert.notInclude(text, "Your presentation stopped");
    }
  }).pipe(Effect.scoped),
);

it.effect("keeps a presentation made without a call for the next one on its thread", () =>
  Effect.gen(function* () {
    const { appended, ask, connect, events, present, sent, shown, speak, told } =
      yield* makePresentation(false);
    const missing = yield* Effect.flip(
      present({ steps: [{ say: "Look.", stage: { show: { kind: "diagram" } } }] }),
    );
    assert.match(missing.message, /needs `source`/);
    const queued = yield* present({
      steps: [{ say: "Look.", stage: { layout: { detailsVisible: true } } }],
    });
    assert.deepInclude(queued, { status: "queued_for_call", appliedFirstStage: false });
    assert.include(queued.note, "could not show all");
    assert.equal((yield* present({ resume: true })).totalSteps, 1);
    assert.deepInclude(yield* present({ steps: walkthrough }), {
      status: "queued_for_call",
      totalSteps: 3,
      appliedFirstStage: true,
    });
    assert.deepInclude((yield* shown).items[0], { kind: "diagram", title: "Flow" });
    yield* connect;
    yield* ask("present", "Show me what you found", nativeThreadId, true);
    yield* handoffResult(events);
    yield* told;
    assert.include(sent.at(-1)!.message.text, "[3 presentation steps prepared for this thread;");
    assert.equal(yield* Queue.size(appended), 0);
    assert.deepInclude(yield* present({ resume: true }), { status: "presenting", totalSteps: 3 });
    for (const { say } of walkthrough) {
      assert.equal(yield* told, say);
      yield* speak("assistant", say);
    }
  }).pipe(Effect.scoped),
);

it.effect("does not read out the answer of a turn that presents it, only that of a question", () =>
  Effect.gen(function* () {
    const harness = yield* makePresentation();
    const { appended, askAgent, events, holdTurns, present, script, speak, steered, told } =
      harness;
    script.replies.set("Walk me through it", [{ text: "Walked through the flow." }]);
    const release = yield* holdTurns;
    const runId = yield* askAgent("walk", "Walk me through it");
    yield* present({ steps: walkthrough.slice(0, 1), runId });
    yield* told;
    yield* release;
    // It is over for the thread while the call still speaks.
    assert.equal(yield* handoffResult(events), "");
    yield* speak("assistant", walkthrough[0]!.say);
    yield* harness.drain;
    yield* TestClock.adjust("1 minute");
    assert.equal(yield* Queue.size(appended), 0);

    // The user interrupts with a question that joins the turn, whose final reply answers it.
    script.replies.set("Once more", [{ text: "Workers retry twice." }]);
    const releaseAgain = yield* holdTurns;
    const nextRun = yield* askAgent("again", "Once more");
    yield* present({ steps: walkthrough, runId: nextRun });
    yield* told;
    yield* harness.ask("question", "How often do workers retry?");
    yield* Queue.take(steered);
    yield* releaseAgain;
    assert.include(yield* told, "Workers retry twice.");
    assert.equal(yield* Queue.size(appended), 0);
  }).pipe(Effect.scoped),
);

it.effect("a turn of an ended call neither starts nor stops a presentation of the next call", () =>
  Effect.gen(function* () {
    const { askAgent, holdTurns, present, service, shown, speak, starts, steps, thread, told } =
      yield* makePresentation();
    const release = yield* holdTurns;
    const runId = yield* askAgent("walk", "Walk me through it");
    yield* service.stop(attempt);
    yield* service.start({ ...secondAttempt, threadId: thread, offerSdp });
    const callOn = starts.at(-1)!.providerThreadId;
    yield* present({ steps: walkthrough });
    yield* told;
    const before = yield* shown;
    const stale = { say: "An old story.", stage: { close: {} } };
    for (const mode of ["replace", "append"] as const)
      assert.deepInclude(yield* present({ steps: [stale], mode, runId }), {
        status: "queued_for_call",
        appliedFirstStage: false,
      });
    assert.deepEqual(yield* shown, before);
    yield* speak("assistant", walkthrough[0]!.say, callOn);
    assert.equal(yield* told, walkthrough[1]!.say);
    assert.deepInclude(yield* Queue.take(steps), { stepIndex: 0, outcome: "completed" });
    yield* release;
  }).pipe(Effect.scoped),
);

it.effect(
  "logs how each step of a presentation went, with its paint and without a word of it",
  () =>
    Effect.gen(function* () {
      const { callId, events, present, service, speak, stage, steps, thread, told } =
        yield* makePresentation();
      yield* present({ steps: walkthrough.slice(1, 2).concat(walkthrough.slice(0, 1)) });
      // There is no diagram yet whose nodes could light up, but what it says is still worth hearing.
      yield* told;
      yield* speak("assistant", walkthrough[1]!.say);
      const failed = yield* Queue.take(steps);
      yield* told;
      const [cue] = (yield* takeUntil(
        events,
        (event) => event.type === "status" && event.cue !== undefined,
      )).flatMap((event) => (event.type === "status" && event.cue ? [event.cue] : []));
      const { revision } = yield* stage.get(thread);
      assert.deepInclude(cue, { stageThreadId: thread, stageRevision: revision });
      yield* service.reportTiming({ attemptId, cueId: secondAttemptId, cueStepToPaintMs: 999 });
      yield* service.reportTiming({ attemptId, cueId: cue!.cueId, cueStepToPaintMs: 42 });
      yield* speak("assistant", walkthrough[0]!.say);
      const painted = yield* Queue.take(steps);
      const common = { callId, attemptId, totalSteps: 2, hasStage: true, waitReason: "reply_done" };
      assert.deepInclude(failed, {
        ...common,
        stepIndex: 0,
        stageApplyMs: null,
        cueStepToPaintMs: null,
        outcome: "stage_failed",
      });
      assert.deepInclude(painted, {
        ...common,
        stepIndex: 1,
        stageApplyMs: 0,
        cueStepToPaintMs: 42,
        outcome: "completed",
      });
      assert.notMatch(
        JSON.stringify([failed, painted]),
        /secret|worker|gateway|Flow|graph|src|thread-/i,
      );
    }).pipe(Effect.scoped),
);

it.effect.each(["the call is held", "the user arranges the Stage"] as const)(
  "a presentation changes nothing on the Stage once %s, however far its change was",
  (how) =>
    Effect.gen(function* () {
      const { appended, holdStage, present, service, stage, steps, thread, told } =
        yield* makePresentation();
      yield* stage.show(thread, { kind: "diff" });
      const held = yield* holdStage;
      yield* present({ steps: walkthrough });
      yield* held.reached;
      if (how === "the call is held") yield* service.reportTiming({ attemptId, listening: "held" });
      else {
        const { revision } = yield* stage.get(thread);
        yield* stage.syncFromClient(thread, { baseRevision: revision, layout: "stage" });
      }
      const mine = yield* stage.get(thread);
      yield* held.release;
      assert.deepInclude(yield* Queue.take(steps), {
        stepIndex: 0,
        outcome: "interrupted",
        waitReason: how === "the call is held" ? "held" : "stage_changed",
      });
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(yield* stage.get(thread), mine);
      assert.equal(yield* Queue.size(appended), 0);
      yield* service.reportTiming({ attemptId, listening: "live" });
      yield* present({ resume: true });
      assert.equal(yield* told, walkthrough[0]!.say);
      assert.equal((yield* stage.get(thread)).panes[0]?.items.length, 2);
    }).pipe(Effect.scoped),
);

it.effect("a step cut off between two panes goes on with the second", () =>
  Effect.gen(function* () {
    const { holdStage, present, script, service, stage, steps, thread, told } =
      yield* makePresentation();
    const held = yield* holdStage;
    const hold = script.beforeStage;
    script.beforeStage = Effect.sync(() => {
      script.beforeStage = hold;
    });
    const show = ["a", "b"].map((path) => ({ kind: "diff", path, pane: "new" }) as const);
    yield* present({ steps: [{ say: "These two belong together.", stage: { show } }] });
    yield* held.reached;
    yield* service.reportTiming({ attemptId, listening: "interrupted" });
    yield* held.release;
    yield* Queue.take(steps);
    const { panes, revision } = yield* stage.get(thread);
    assert.deepEqual(
      panes.map(({ activeItemId }) => activeItemId),
      ["diff:a"],
    );
    yield* present({ resume: true });
    assert.equal(yield* told, "These two belong together.");
    const after = yield* stage.get(thread);
    assert.deepEqual(
      after.panes.map(({ activeItemId }) => activeItemId),
      ["diff:a", "diff:b"],
    );
    assert.equal(after.revision, revision + 1);
  }).pipe(Effect.scoped),
);

it.effect("an older presentation never takes the place of a newer one it was stopped for", () =>
  Effect.gen(function* () {
    const { appended, holdSpeechStop, present, speak, steps, told } = yield* makePresentation();
    const [second, third, more] = ["The second.", "The third.", "And one more."];
    const held = yield* holdSpeechStop;
    yield* present({ steps: walkthrough });
    yield* told;
    const older = yield* present({ steps: [{ say: second }] }).pipe(Effect.forkChild);
    yield* held.stopping;
    const newer = yield* Effect.all(
      [present({ steps: [{ say: third }] }), present({ steps: [{ say: more }], mode: "append" })],
      { concurrency: "unbounded" },
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    yield* held.release;
    yield* Fiber.join(older);
    assert.deepEqual(
      (yield* Fiber.join(newer)).map(({ status, totalSteps }) => [status, totalSteps]),
      [
        ["presenting", 1],
        ["presenting", 2],
      ],
    );
    yield* Stream.fromQueue(appended).pipe(
      Stream.takeUntil(({ text }) => text === third),
      Stream.runDrain,
    );
    yield* speak("assistant", third);
    assert.equal(yield* told, more);
    yield* speak("assistant", more);
    yield* Stream.fromQueue(steps).pipe(
      Stream.takeUntil(({ outcome, stepIndex }) => outcome === "completed" && stepIndex === 1),
      Stream.runDrain,
    );
    yield* Effect.flip(present({ resume: true }));
  }).pipe(Effect.scoped),
);

it.effect("a presentation does not begin over what the user says while it replaces another", () =>
  Effect.gen(function* () {
    const { appended, holdSpeechStop, present, service, stage, thread, told } =
      yield* makePresentation();
    const held = yield* holdSpeechStop;
    yield* present({ steps: walkthrough });
    yield* told;
    const next = yield* present({ steps: walkthrough.slice(1) }).pipe(Effect.forkChild);
    yield* held.stopping;
    yield* service.reportTiming({ attemptId, listening: "interrupted" });
    const { revision } = yield* stage.get(thread);
    yield* held.release;
    assert.deepInclude(yield* Fiber.join(next), { status: "paused", totalSteps: 2 });
    yield* TestClock.adjust("1 minute");
    assert.equal(yield* Queue.size(appended), 0);
    assert.equal((yield* stage.get(thread)).revision, revision);
    assert.deepInclude(yield* present({ resume: true }), { status: "presenting", totalSteps: 2 });
  }).pipe(Effect.scoped),
);

it.effect(
  "presentations made at once without a call keep every step, and leave a call its Stage",
  () =>
    Effect.gen(function* () {
      const { events, holdStage, present, service, shown, speak, stage, thread, told } =
        yield* makePresentation(false);
      const { callId } = yield* service.start({ ...attempt, offerSdp });
      const held = yield* holdStage;
      const first = yield* present({ steps: walkthrough.slice(0, 1), mode: "append" }).pipe(
        Effect.forkChild,
      );
      yield* held.reached;
      const second = yield* present({ steps: walkthrough.slice(1), mode: "append" }).pipe(
        Effect.forkChild,
      );
      const moved = yield* service
        .switchThread({ threadId, callId, toThreadId: thread })
        .pipe(Effect.forkChild);
      yield* held.release;
      assert.isTrue((yield* Fiber.join(first)).appliedFirstStage);
      assert.equal((yield* Fiber.join(second)).totalSteps, 3);
      yield* Fiber.join(moved);
      yield* takeUntil(events, (event) => event.type === "switched");
      const { revision } = yield* stage.get(thread);
      // The first visual is open already, so it is not opened again.
      yield* present({ resume: true });
      for (const { say } of walkthrough) {
        const next = Stream.fromEffect(told).pipe(Stream.forever);
        yield* next.pipe(
          Stream.takeUntil((text) => text === say),
          Stream.runDrain,
        );
        if (say === walkthrough[0]!.say)
          assert.equal((yield* stage.get(thread)).revision, revision);
        yield* speak("assistant", say);
      }
      assert.lengthOf((yield* shown).items, 2);
    }).pipe(Effect.scoped),
);

it.effect.each(["on a call", "before a call"] as const)(
  "resuming a presentation begun %s closes nothing twice",
  (when) =>
    Effect.gen(function* () {
      const { appended, connect, present, service, stage, steps, thread, told } =
        yield* makePresentation(when === "on a call");
      for (const path of ["a", "b", "c"])
        yield* stage.show(thread, { kind: "diff", path, pane: "new" });
      const paths = Effect.map(stage.get(thread), ({ panes }) =>
        panes.map(({ activeItemId }) => activeItemId),
      );
      yield* present({ steps: [{ say: "These two are left.", stage: { close: { pane: 1 } } }] });
      if (when === "before a call") {
        assert.deepEqual(yield* paths, ["diff:b", "diff:c"]);
        yield* connect;
        yield* present({ resume: true });
      }
      yield* told;
      assert.deepEqual(yield* paths, ["diff:b", "diff:c"]);
      yield* service.reportTiming({ attemptId, listening: "interrupted" });
      yield* Queue.take(steps);
      yield* Queue.clear(appended);
      yield* present({ resume: true });
      assert.equal(yield* told, "These two are left.");
      assert.deepEqual(yield* paths, ["diff:b", "diff:c"]);
    }).pipe(Effect.scoped),
);

it.effect("resuming a presentation leaves the Stage as the user has it since", () =>
  Effect.gen(function* () {
    const { appended, present, service, stage, steps, thread, told } = yield* makePresentation();
    const first = walkthrough[0]!;
    yield* present({
      steps: [
        {
          say: first.say,
          stage: { show: { ...first.stage.show, pane: "active" }, layout: { rows: 2 } },
        },
      ],
    });
    yield* told;
    yield* service.reportTiming({ attemptId, listening: "interrupted" });
    yield* Queue.take(steps);
    yield* stage.close(thread, { all: true });
    for (let index = 0; index < 12; index += 1)
      yield* stage.show(thread, { kind: "diff", path: `mine-${index}` });
    const { revision } = yield* stage.get(thread);
    yield* stage.syncFromClient(thread, { baseRevision: revision, layout: "stage", rows: 1 });
    const mine = yield* stage.get(thread);
    yield* Queue.clear(appended);
    yield* present({ resume: true });
    assert.equal(yield* told, first.say);
    assert.deepEqual(yield* stage.get(thread), mine);
  }).pipe(Effect.scoped),
);

it.effect("a presentation leaves what the user arranged while it replaced another", () =>
  Effect.gen(function* () {
    const { appended, holdSpeechStop, present, stage, thread, told } = yield* makePresentation();
    yield* stage.show(thread, { kind: "diff" });
    const held = yield* holdSpeechStop;
    yield* present({ steps: [{ say: "First." }] });
    yield* told;
    const next = yield* present({ steps: [{ say: "Second.", stage: { close: {} } }] }).pipe(
      Effect.forkChild,
    );
    yield* held.stopping;
    const { revision } = yield* stage.get(thread);
    yield* stage.syncFromClient(thread, { baseRevision: revision, layout: "stage" });
    const mine = yield* stage.get(thread);
    yield* held.release;
    assert.deepInclude(yield* Fiber.join(next), { status: "paused", totalSteps: 1 });
    yield* TestClock.adjust("1 minute");
    assert.deepEqual(yield* stage.get(thread), mine);
    assert.equal(yield* Queue.size(appended), 0);
  }).pipe(Effect.scoped),
);

it.effect("a presentation whose turn was looked up slowly never replaces a newer one", () =>
  Effect.gen(function* () {
    const { appended, askAgent, holdTurns, present, script, speak, steps, told } =
      yield* makePresentation();
    const release = yield* holdTurns;
    const runId = yield* askAgent("walk", "Walk me through it");
    const [reached, gate] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    script.beforePrompts = Deferred.succeed(reached, undefined).pipe(
      Effect.andThen(Deferred.await(gate)),
    );
    const older = yield* Effect.flip(present({ steps: [{ say: "Old." }], runId })).pipe(
      Effect.forkChild,
    );
    yield* Deferred.await(reached);
    yield* present({ steps: walkthrough.slice(0, 1), runId });
    assert.equal(yield* told, walkthrough[0]!.say);
    yield* Deferred.succeed(gate, undefined);
    assert.match((yield* Fiber.join(older)).message, /asked for later/);
    assert.equal(yield* Queue.size(appended), 0);
    yield* speak("assistant", walkthrough[0]!.say);
    assert.deepInclude(yield* Queue.take(steps), { stepIndex: 0, outcome: "completed" });
    yield* release;
  }).pipe(Effect.scoped),
);

it.effect("a presentation looked up slowly waits when the user has talked since", () =>
  Effect.gen(function* () {
    const { appended, askAgent, events, holdTurns, present, script, speak } =
      yield* makePresentation();
    const release = yield* holdTurns;
    const runId = yield* askAgent("walk", "Walk me through it");
    const [reached, gate] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    script.beforePrompts = Deferred.succeed(reached, undefined).pipe(
      Effect.andThen(Deferred.await(gate)),
    );
    const slow = yield* present({ steps: walkthrough, runId }).pipe(Effect.forkChild);
    yield* Deferred.await(reached);
    yield* Queue.clear(events);
    yield* speak("user", "Wait, not yet.");
    yield* takeUntil(events, (event) => event.type === "transcript" && event.done);
    yield* Deferred.succeed(gate, undefined);
    assert.deepInclude(yield* Fiber.join(slow), { status: "paused", totalSteps: 3 });
    assert.equal(yield* Queue.size(appended), 0);
    yield* release;
  }).pipe(Effect.scoped),
);

it.effect("reads out the answer after all when the call refuses the presentation of it", () =>
  Effect.gen(function* () {
    const { askAgent, events, holdTurns, present, realtime, script, steps } =
      yield* makePresentation();
    script.replies.set("Walk me through it", [{ text: "The gateway calls the workers." }]);
    const release = yield* holdTurns;
    const runId = yield* askAgent("walk", "Walk me through it");
    realtime.appendSpeech = () => Effect.fail(codexError("unknown method"));
    yield* present({ steps: walkthrough, runId });
    assert.deepInclude(yield* Queue.take(steps), {
      stepIndex: 0,
      outcome: "speech_failed",
      waitReason: "speech_refused",
    });
    yield* release;
    assert.include(yield* handoffResult(events), "The gateway calls the workers.");
    assert.equal(yield* Queue.size(steps), 0);
  }).pipe(Effect.scoped),
);

it.effect("reads out the answer of a turn whose own steps the call refused", () =>
  Effect.gen(function* () {
    const { askAgent, events, holdTurns, present, realtime, script, speak, steps, told } =
      yield* makePresentation();
    script.replies.set("And the workers?", [{ text: "The workers retry twice." }]);
    const release = yield* holdTurns;
    const runId = yield* askAgent("workers", "And the workers?");
    // Something else presents, and the turn adds to it.
    yield* present({ steps: walkthrough.slice(0, 1) });
    yield* told;
    assert.deepInclude(yield* present({ steps: walkthrough.slice(1, 2), mode: "append", runId }), {
      status: "presenting",
      totalSteps: 2,
    });
    realtime.appendSpeech = () => Effect.fail(codexError("unknown method"));
    yield* speak("assistant", walkthrough[0]!.say);
    assert.deepInclude(yield* Queue.take(steps), { stepIndex: 0, outcome: "completed" });
    assert.deepInclude(yield* Queue.take(steps), { stepIndex: 1, outcome: "speech_failed" });
    yield* release;
    assert.include(yield* handoffResult(events), "The workers retry twice.");
  }).pipe(Effect.scoped),
);

it.effect("stops for a question that repeats one from before the presentation", () =>
  Effect.gen(function* () {
    const { ask, emit, events, holdTurns, present, steps, told } = yield* makePresentation();
    const release = yield* holdTurns;
    yield* ask("question", "What does this do?", nativeThreadId, true);
    yield* takeUntil(events, (event) => event.type === "handoff" && event.phase === "working");
    yield* present({ steps: walkthrough });
    yield* told;
    yield* TestClock.adjust("10 seconds");
    yield* emit({
      type: "transcript",
      threadId: nativeThreadId,
      role: "user",
      text: "What does this do?",
      done: true,
    });
    assert.deepInclude(yield* Queue.take(steps), { stepIndex: 0, waitReason: "barge_in" });
    yield* release;
  }).pipe(Effect.scoped),
);

it.effect("stops for words that arrive only once complete, but not for the request itself", () =>
  Effect.gen(function* () {
    const { emit, events, holdTurns, present, steps, told, ...rest } = yield* makePresentation();
    const says = (text: string) =>
      emit({ type: "transcript", threadId: nativeThreadId, role: "user", text, done: true });
    const release = yield* holdTurns;
    yield* emit({
      type: "item",
      threadId: nativeThreadId,
      item: {
        type: "handoff_request",
        handoff_id: "walk",
        input_transcript: "Walk me through the workers",
      },
    });
    yield* takeUntil(events, (event) => event.type === "handoff" && event.phase === "working");
    // Long enough for the transcript to have forgotten that it still waits for these words.
    yield* TestClock.adjust("20 seconds");
    yield* present({ steps: walkthrough });
    yield* told;
    for (const text of ["Walk me through the workers.", "Okay."]) {
      yield* says(text);
      yield* takeUntil(events, (event) => event.type === "transcript" && event.done);
    }
    yield* rest.begins("Requests enter");
    assert.equal(yield* Queue.size(steps), 0);
    yield* says("Hold on, what is a gateway?");
    assert.deepInclude(yield* Queue.take(steps), { stepIndex: 0, waitReason: "barge_in" });
    yield* release;
  }).pipe(Effect.scoped),
);

it.effect("a call that stays silent does not run through its presentation", () =>
  Effect.gen(function* () {
    const { appended, present, speak, steps, told } = yield* makePresentation();
    yield* present({ steps: walkthrough });
    yield* told;
    yield* TestClock.adjust("10 minutes");
    assert.deepInclude(yield* Queue.take(steps), {
      stepIndex: 0,
      outcome: "speech_failed",
      waitReason: "no_speech",
    });
    assert.equal(yield* Queue.size(steps), 0);
    assert.equal(yield* Queue.size(appended), 0);
    assert.deepInclude(yield* present({ resume: true }), { status: "presenting", totalSteps: 3 });
    assert.equal(yield* told, walkthrough[0]!.say);
    yield* speak("assistant", walkthrough[0]!.say);
    assert.equal(yield* told, walkthrough[1]!.say);
  }).pipe(Effect.scoped),
);
