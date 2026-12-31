import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderTurnId,
  RuntimeRequestId,
  type RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  STREAMING_VOICE_MAX_MIC_CHUNK_BYTES,
  STREAMING_VOICE_PATH,
  STREAMING_VOICE_REPLY_SAMPLE_RATE,
  StreamingVoiceEvent,
  type StreamingVoiceCommand,
} from "@t3tools/contracts/streamingVoice";
import type { StageActionResult } from "@t3tools/contracts/stage";
import {
  SPEECH_MAX_OPTIONS_BYTES,
  type LiveVoiceStreamingSpeechProvider,
} from "@t3tools/contracts/speech";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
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
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as Calls from "../../../testkit/story/Calls.ts";
import * as StubAdapter from "../../../testkit/story/StubAdapter.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderRegistryMock from "../../provider/testUtils/providerRegistryMock.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "../../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CloudSpeech from "../../speech/CloudSpeech.ts";
import * as StageService from "../../stage/StageService.ts";
import * as LiveVoiceDecisions from "../LiveVoiceDecisions.ts";
import {
  answerDecisions,
  readSaid,
  type SpokenMeaning,
} from "../../../testkit/DecisionsFixture.ts";
import { withBothThreads } from "../liveVoiceMove.ts";
import * as LiveVoice from "../LiveVoiceService.ts";
import {
  StreamingSpeechConnectionError,
  type StreamingSpeechError,
  StreamingSpeechKeyMissingError,
  StreamingSpeechKeyRejectedError,
  StreamingSpeechKeyUnreadableError,
  StreamingSpeechLimitError,
  StreamingSpeechProviderError,
} from "./StreamingSpeechError.ts";
import { StreamingSpeech } from "./streamingSpeechLayer.ts";
import { StreamingStt, type StreamingSttEvent } from "./StreamingStt.ts";
import { StreamingTts, type StreamingTtsEvent } from "./StreamingTts.ts";
import * as StreamingVoiceService from "./StreamingVoiceService.ts";
import { streamingVoiceRouteLayer } from "./streamingVoiceRoute.ts";

const threadId = ThreadId.make("thread-streaming-voice");
const otherThreadId = ThreadId.make("thread-beside-it");
const attemptId = "92df7d1b-606b-4495-8cee-01a98ed8bee5";
const otherAttemptId = "c2469531-645e-47b6-9e83-259d65a2dde4";
const decisionAnswer = (choice: string, needsAgent: boolean): SpokenMeaning => ({
  viewport_action: choice,
  work: Number(needsAgent),
});
/** What the fast model makes of these, until a test answers for it. All else is for the agent. */
const MEANINGS: Readonly<Record<string, SpokenMeaning>> = {
  "Okay, switch to Markets RS.": { thread: "Markets RS" },
  "Switch to Markets RS.": { thread: "Markets RS" },
  "Switch to Markets RS and check the fees.": { thread: "Markets RS", work: 1 },
  "Switch to the voice call thread.": { thread: "Voice call" },
  "Switch back.": { thread: "previous" },
};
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
  runtimeMode: "approval-required" | "full-access",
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
    readonly provider: LiveVoiceStreamingSpeechProvider | null;
    readonly language: string | undefined;
    readonly events: SpeechEvents<StreamingSttEvent>;
    readonly audio: Queue.Queue<Uint8Array>;
    readonly closed: Deferred.Deferred<void>;
  }>();
  const voices = yield* Queue.unbounded<{
    readonly provider: LiveVoiceStreamingSpeechProvider | null;
    readonly events: SpeechEvents<StreamingTtsEvent>;
    readonly closed: Deferred.Deferred<void>;
  }>();
  /** Holds back audio, as a provider that is still working on it. */
  const script = {
    audio: Effect.void as Effect.Effect<unknown>,
    refuseHearing: false,
    /** Why the next connections that speak are refused. */
    refuseSpeaking: [] as Array<StreamingSpeechError>,
    /** Holds back the connection that hears the user. */
    connect: Effect.void as Effect.Effect<unknown>,
    /** Holds back the end of a connection made while it is set. */
    disconnect: Effect.void as Effect.Effect<unknown>,
    /** Runs before the provider answers a steer. */
    steer: Effect.void as Effect.Effect<unknown>,
    /** Runs before the engine sets a mode in the thread. */
    setMode: Effect.void as Effect.Effect<unknown>,
    /** Runs once, after a call has read the thread's position for the settings it was given. */
    picked: undefined as Effect.Effect<unknown> | undefined,
    /** Runs before the engine reads its settings. */
    readSettings: Effect.void as Effect.Effect<unknown>,
    /** Runs after the engine has read which approvals and questions are open. */
    readOpen: Effect.void as Effect.Effect<unknown>,
    /** Runs before a request reaches the thread. */
    send: Effect.void as Effect.Effect<unknown>,
    /** Runs while a provider opens a session. */
    openSession: Effect.void as Effect.Effect<unknown>,
    /** Runs while a provider loads a conversation. */
    loadThread: Effect.void as Effect.Effect<unknown>,
  };
  const stt = (provider: LiveVoiceStreamingSpeechProvider | null) =>
    StreamingStt.of({
      connect: Effect.fn("StreamingVoiceTest.stt")(function* (options) {
        yield* script.connect;
        if (script.refuseHearing) return yield* lost;
        const events = yield* Queue.unbounded<
          StreamingSttEvent,
          StreamingSpeechError | Cause.Done
        >();
        const audio = yield* Queue.unbounded<Uint8Array>();
        const closed = yield* Deferred.make<void>();
        const { disconnect } = script;
        yield* Effect.addFinalizer(() =>
          Effect.andThen(disconnect, Deferred.succeed(closed, undefined)),
        );
        yield* Queue.offer(hearing, {
          provider,
          language: options?.language,
          events,
          audio,
          closed,
        });
        return {
          events: Stream.fromQueue(events),
          send: (pcm: Uint8Array) => Queue.offer(audio, pcm).pipe(Effect.asVoid),
        };
      }),
    });
  const tts = (provider: LiveVoiceStreamingSpeechProvider | null) =>
    StreamingTts.of({
      connect: Effect.fn("StreamingVoiceTest.tts")(function* () {
        const refused = script.refuseSpeaking.shift();
        if (refused !== undefined) return yield* refused;
        const events = yield* Queue.bounded<StreamingTtsEvent, StreamingSpeechError | Cause.Done>(
          4,
        );
        const closed = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
        yield* Queue.offer(voices, { provider, events, closed });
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
  const layer = Layer.succeed(StreamingSpeech, {
    forCall: (provider) =>
      Context.make(StreamingStt, stt(provider)).pipe(Context.add(StreamingTts, tts(provider))),
  });
  return { hearing, voices, script, layer };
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
  readonly end: (
    status: "completed" | "interrupted" | "failed" | "dropped",
    failure?: OrchestrationV2ProviderFailure,
  ) => Effect.Effect<void>;
}

type WriteOptions = NonNullable<Parameters<ModelTurn["write"]>[2]>;

const makeHarnessWith = Effect.fnUntraced(function* (
  managedPolicy?: Parameters<typeof ServerSettings.layerTest>[1],
) {
  const speech = yield* makeSpeech;
  const turns = yield* Queue.unbounded<ModelTurn>();
  const deciding = yield* Queue.unbounded<Deferred.Deferred<Response | SpokenMeaning>>();
  let isAsked = false;
  const decisionsHttp = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const response = yield* Deferred.make<Response | SpokenMeaning>();
        if (isAsked) yield* Queue.offer(deciding, response);
        const answer = isAsked
          ? yield* Deferred.await(response)
          : (MEANINGS[readSaid(request)] ?? { work: 1 });
        return HttpClientResponse.fromWeb(
          request,
          answer instanceof Response ? answer : answerDecisions(request, answer),
        );
      }),
    ),
  );
  const steers = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterSteerInput>();
  /** What the engine holds of the provider sessions. */
  const held = { subscriptions: 0, sessions: 0 };
  const calls = Calls.make(Quiescence.makeController().tracker);
  const realtimeEvents = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterRealtimeEvent>();
  const stopped = yield* Queue.unbounded<string>();
  const realtimeThreads = yield* Queue.unbounded<string>();
  const realtime = {
    subscribe: PubSub.subscribe(realtimeEvents).pipe(Effect.map(Stream.fromSubscription)),
    start: ({ providerThreadId }) =>
      Queue.offer(realtimeThreads, providerThreadId).pipe(
        Effect.andThen(
          PubSub.publish(realtimeEvents, {
            type: "sdp",
            threadId: providerThreadId,
            answerSdp: "test answer",
          }),
        ),
        Effect.asVoid,
      ),
    appendText: () => Effect.void,
    appendSpeech: () => Effect.void,
    stop: ({ providerThreadId }) => Queue.offer(stopped, providerThreadId).pipe(Effect.asVoid),
  } satisfies ProviderAdapter.ProviderAdapterRealtime;
  let beforeReadPrompts = Effect.void;
  /** The permissions each session was opened with, and the threads that were loaded. */
  const provided = { opened: [] as Array<string>, loaded: [] as Array<ThreadId> };
  /** Tells when a session begins to open or to load a thread, and when it has closed. */
  const providing = {
    suggestions: [] as boolean[],
    ahead: undefined as Parameters<
      ProviderAdapter.ProviderAdapterSessionRuntime["resumeThread"]
    >[0]["aheadOfTurn"],
    opening: yield* Queue.unbounded<void>(),
    loading: yield* Queue.unbounded<void>(),
    closed: yield* Queue.unbounded<void>(),
  };
  const adapters = ["codex", "claude"].map((key) => {
    const adapter = StubAdapter.make({
      key,
      config: {
        driver: key === "claude" ? "claudeAgent" : "codex",
        // Claude takes a message sent during a turn only after it here. As in the real one, a
        // live session keeps its permissions and serves one thread.
        ...(key === "claude"
          ? {
              capabilities: {
                sessions: {
                  supportsRuntimeModeSwitchInSession: false,
                  supportsMultipleProviderThreadsPerSession: false,
                },
                turns: { supportsActiveSteering: false },
              },
            }
          : {}),
      },
      calls,
      turns: new Map(),
    });
    return {
      ...adapter,
      openSession: Effect.fn("StreamingVoiceTest.openSession")(function* (session) {
        providing.suggestions.push(session.initialTurnAllowsPromptSuggestions === true);
        provided.opened.push(session.runtimePolicy.runtimeMode);
        yield* Queue.offer(providing.opening, undefined);
        yield* speech.script.openSession;
        yield* Effect.addFinalizer(() => Queue.offer(providing.closed, undefined));
        const runtime = yield* adapter.openSession(session);
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const { driver } = runtime;
        return {
          ...runtime,
          ...(key === "codex" ? { realtime } : {}),
          events: Stream.fromQueue(events),
          resumeThread: (input) =>
            Effect.suspend(() => {
              provided.loaded.push(input.threadId ?? session.threadId);
              providing.ahead = input.aheadOfTurn;
              return Queue.offer(providing.loading, undefined);
            }).pipe(
              Effect.andThen(Effect.suspend(() => speech.script.loadThread)),
              Effect.andThen(runtime.resumeThread(input)),
            ),
          applyThreadTitle: () => Effect.void,
          unloadThread: () => Effect.void,
          interruptTurn: () => Effect.void,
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
              end: (status, failure) =>
                emit(
                  status === "completed" || status === "interrupted"
                    ? { ...terminal, status, failure: null }
                    : {
                        ...terminal,
                        status: "failed",
                        ...(status === "dropped" ? { promptDropped: true } : {}),
                        failureItemOrdinal: input.runOrdinal * 100 + 99,
                        failure: failure ?? {
                          class: status === "dropped" ? "transport_error" : "provider_error",
                          message: "The provider stopped responding.",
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
  const layerServerSettings = ServerSettings.layerTest(
    {
      liveVoiceEnabled: !managedPolicy?.lockedSettings.includes("liveVoiceEnabled"),
      liveVoiceDecisionsEnabled: true,
      cloudSpeechCredentials: { openai: "test-placeholder" },
      promptSuggestionsEnabled: false,
      continueThreadsAfterServerUpdate: true,
      // The default, which stores streamed text only once its paragraph ends.
      responseStreamingMode: "paragraph",
      providerInstances: Object.fromEntries(
        adapters.map(({ driver, instanceId }) => [instanceId, { driver, enabled: true }]),
      ),
    },
    managedPolicy,
  ).pipe(Layer.orDie);
  const database = SqlitePersistence.layerMemory;
  const runtime = yield* Layer.build(
    ProviderReplayHarness.layerWithRegistry(
      { name: "streaming-voice" },
      ProviderAdapterRegistry.layerFromAdapters(adapters),
      { layerServerSettings, databaseLayer: database },
    ).pipe(
      Layer.provideMerge(layerServerSettings),
      Layer.provideMerge(NodeCrypto.layer),
      Layer.provideMerge(ProjectStore.layer.pipe(Layer.provide(database))),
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
            ...(driver === "claudeAgent" ? { supportedRuntimeModes: ["approval-required"] } : {}),
            models: [
              {
                slug: selection(instanceId).model,
                name: driver === "codex" ? "Sol" : "Claude Sonnet",
                ...(driver === "claudeAgent" ? { shortName: "Sonnet" } : {}),
                isCustom: false,
                capabilities: null,
              },
            ],
          })),
        ),
      ),
    ),
  );
  const orchestrator = Context.get(runtime, Orchestrator.OrchestratorV2);
  const sessions = Context.get(runtime, ProviderSessionManager.ProviderSessionManagerV2);
  const threads = Context.get(runtime, ThreadManagementService.ThreadManagementService);
  const serverSettings = Context.get(runtime, ServerSettings.ServerSettingsService);
  const watched = new WeakMap<object, ProviderAdapter.ProviderAdapterSessionRuntime>();
  const count = (kind: keyof typeof held, by: number) =>
    Effect.sync(() => {
      held[kind] += by;
    });
  /** The engine as a server start makes it, which knows nothing of earlier calls. */
  const startServer = Layer.build(
    LiveVoice.layer.pipe(
      Layer.provideMerge(
        StreamingVoiceService.layer.pipe(
          Layer.provide(speech.layer),
          Layer.provide(
            Layer.succeed(ServerSettings.ServerSettingsService, {
              ...serverSettings,
              getSettings: Effect.suspend(() => speech.script.readSettings).pipe(
                Effect.andThen(serverSettings.getSettings),
              ),
            }),
          ),
        ),
      ),
      Layer.provide(
        LiveVoiceDecisions.layer.pipe(
          Layer.provide(
            CloudSpeech.layer.pipe(
              Layer.provide(
                Layer.succeed(SecretResolver.SecretResolver, {
                  read: (references) => Effect.succeed(references.map(() => undefined)),
                  invalidate: () => Effect.void,
                  label: Effect.succeed,
                }),
              ),
            ),
          ),
          Layer.provide(decisionsHttp),
        ),
      ),
      Layer.provide(
        Layer.succeed(ThreadManagementService.ThreadManagementService, {
          ...threads,
          getThreadRecords: (id, fields, query) =>
            Effect.suspend(() => {
              if (
                query?.turnItemTypes?.[0] !== "user_message" ||
                query.turnItemRunIds === undefined
              )
                return Effect.void;
              const wait = beforeReadPrompts;
              beforeReadPrompts = Effect.void;
              return wait;
            }).pipe(
              Effect.andThen(threads.getThreadRecords(id, fields, query)),
              Effect.tap(() =>
                query?.runtimeRequestStatuses === undefined ? Effect.void : speech.script.readOpen,
              ),
            ),
          getThreadEventSequence: (id) =>
            threads.getThreadEventSequence(id).pipe(
              Effect.tap(() => {
                const { picked } = speech.script;
                speech.script.picked = undefined;
                return picked ?? Effect.void;
              }),
            ),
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
    Effect.map((built) => ({
      service: Context.get(built, StreamingVoiceService.StreamingVoiceService),
      voice: Context.get(built, LiveVoice.LiveVoiceService),
    })),
  );
  let { service, voice } = yield* startServer;
  const projectId = ProjectId.make("project-voice");
  const at = DateTime.formatIso(yield* DateTime.now);
  yield* Context.get(runtime, ProjectStore.ProjectStoreV2).apply({
    sequence: 1,
    eventId: EventId.make("streaming-voice-project"),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Voice project",
      workspaceRoot: "/work/voice",
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  const createThread = (id: ThreadId, title: string) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${id}`),
      threadId: id,
      projectId,
      title,
      modelSelection: selection("codex"),
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  yield* createThread(threadId, "Voice call");
  yield* createThread(otherThreadId, "Markets RS");

  /** Opens a call and shows what its client gets, one line per frame. */
  const open = Effect.fnUntraced(function* (
    command: Extract<StreamingVoiceCommand, { type: "start" }> = start,
    /** Has the client play each reply to its end as soon as it is there. */
    plays = false,
  ) {
    const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
      Scope.close(scope, Exit.void),
    );
    const call = yield* voice.openStreaming(command).pipe(Scope.provide(scope));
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
      Stream.tap((frame) =>
        plays && !(frame instanceof Uint8Array) && frame.type === "reply-audio-finished"
          ? call.handle({ type: "playback-finished", replyId: frame.replyId })
          : Effect.void,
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
                : frame.type === "model-pick"
                  ? `model-pick ${frame.threadId} ${frame.pick.selection.model}`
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
      Stream.fromEffectRepeat(Queue.take(got)).pipe(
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
    orchestrator
      .streamStoredEventsFrom({ threadId: input.threadId, eventType: "run.updated" })
      .pipe(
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
    presentViaTool: Effect.fnUntraced(function* (args: Record<string, unknown>) {
      const context = yield* Layer.build(
        McpHttpServer.layerLiveVoiceToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(Layer.succeed(LiveVoice.LiveVoiceService, voice)),
        ),
      ).pipe(Effect.provide(runtime));
      const invocation: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("voice-test"),
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
        requestNamespace: "voice-test",
        thread: {
          threadId,
          providerSessionId: "voice-test-session",
          providerInstanceId: selection("codex").instanceId,
        },
        client: undefined,
      };
      return yield* Context.get(context, McpServer.McpServer)
        .callTool({ name: "t3_live_voice_present", arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, voiceToolClient),
        );
    }),
    awaitRunEnd,
    createThread,
    service,
    restartServer: Context.get(
      runtime,
      ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService,
    )
      .reconcile("startup")
      .pipe(
        Effect.andThen(startServer),
        Effect.map((next) => {
          ({ service, voice } = next);
        }),
      ),
    voice,
    settings: serverSettings,
    stage: Context.get(runtime, StageService.StageService),
    stopped,
    realtimeThreads,
    emitRealtime: (event: ProviderAdapter.ProviderAdapterRealtimeEvent) =>
      PubSub.publish(realtimeEvents, event),
    delayPromptRead: (wait: Effect.Effect<void>) => {
      beforeReadPrompts = wait;
    },
    orchestrator,
    sessions,
    held,
    provided,
    providing,
    turns,
    steers,
    deciding,
    /** Has the test answer for the fast model from here on, through `deciding`. */
    enableRouting: Effect.sync(() => {
      isAsked = true;
    }),
    open,
    hears,
  };
});

const voiceToolClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "streaming-voice-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "streaming-voice-test", version: "1" },
  },
  getClient: Effect.die("Voice cues do not request client capabilities"),
});

const makeHarness = makeHarnessWith();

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
    const note = { item: { phase: "commentary" }, done: true } as const;
    yield* turn.write("first note", "Let me look at the log.", note);
    yield* turn.write("next note", "Now the diff.", note);
    yield* turn.write("answer", "**Two** files changed. The fir");
    expect(yield* client.until("audio Two files changed.")).toEqual([
      "transcript-final What changed?",
      "reply-started 1",
      "reply-text 1 Let me look at the log.",
      "audio Let me look at the log.",
      "reply-audio-finished 1",
      "reply-started 2",
      "reply-text 2 Two files changed.",
      "audio Two files changed.",
    ]);
    const { messages } = yield* orchestrator.getThreadProjection(threadId);
    expect(messages.some(({ text }) => text.includes("files changed"))).toBe(false);

    yield* turn.write("answer", "**Two** files changed. The first is `a.ts`.", { done: true });
    yield* turn.end("completed");
    expect(yield* client.until("reply-audio-finished 2")).toEqual([
      "reply-text 2 The first is a.ts.",
      "audio The first is a.ts.",
      "reply-audio-finished 2",
    ]);
    yield* awaitRunEnd(turn);
    const saved = (yield* orchestrator.getThreadProjection(threadId)).messages;
    const rowOf = (text: string) => saved.find((message) => message.text === text)?.id;
    const answer = rowOf("**Two** files changed. The first is `a.ts`.");
    expect(answer).toBeDefined();
    expect(client.rows).toEqual([
      ["What changed?", rowOf("What changed?")],
      ["Let me look at the log.", rowOf("Let me look at the log.")],
      ["Two files changed.", answer],
      ["The first is a.ts.", answer],
    ]);
  }).pipe(Effect.scoped),
);

it.effect("handles a viewport request without steering the ongoing run", () =>
  Effect.gen(function* () {
    const { deciding, enableRouting, hearing, hears, open, orchestrator, stage, steers, turns } =
      yield* makeHarness;
    yield* enableRouting;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Explain the plan.");
    yield* Deferred.succeed(yield* Queue.take(deciding), decisionAnswer("none", true));
    const prior = yield* Queue.take(turns);
    yield* prior.write("a", "Here is the plan. ");
    yield* client.until("audio Here is the plan.");

    yield* hears(ear, "Okay.");
    yield* client.until("transcript-final Okay.");
    yield* TestClock.adjust("1 second");
    expect(Queue.sizeUnsafe(deciding)).toBe(0);

    const before = yield* stage.get(threadId);
    yield* hears(ear, "Hide", "partial");
    yield* client.until("transcript-partial Hide");
    yield* client.interrupt(1);
    yield* client.until("reply-interrupted 1");
    yield* hears(ear, "Hide the sidebar.");
    yield* Deferred.succeed(yield* Queue.take(deciding), decisionAnswer("sidebar_hide", false));
    expect(yield* client.until("reply-audio-finished 2")).toContain("audio The sidebar is hidden.");
    expect(yield* stage.sidebarVisible(threadId)).toBe(false);
    expect((yield* stage.get(threadId)).revision).toBe(before.revision + 1);

    yield* prior.write("a", "Here is the plan. Keep the tests.", { done: true });
    yield* prior.end("completed");
    const { runs, messages } = yield* orchestrator.getThreadProjection(threadId);
    expect(runs.map(({ id }) => id)).toEqual([prior.input.runId]);
    expect(Queue.sizeUnsafe(steers)).toBe(0);
    const voice = messages.filter(({ runId }) => runId === null);
    expect(voice.map(({ id, role }) => [id, role])).toEqual([
      [client.rows.find(([text]) => text === "Hide the sidebar.")?.[1], "user"],
      [client.rows.find(([text]) => text === "The sidebar is hidden.")?.[1], "assistant"],
    ]);
    expect(voice.map(({ text }) => text)).toEqual(["Hide the sidebar.", "The sidebar is hidden."]);
  }).pipe(Effect.scoped),
);

it.effect("changes the Stage before the text is final, and confirms it once", () => {
  const routed: Array<Record<string, unknown>> = [];
  const logger = Logger.make(({ message }) => {
    const [name, fields] = Array.isArray(message) ? message : [message];
    if (name === "streaming_voice.handoff.routed") routed.push(fields);
  });
  return Effect.gen(function* () {
    const { deciding, enableRouting, hearing, hears, open, orchestrator, stage } =
      yield* makeHarness;
    yield* enableRouting;
    const before = yield* stage.get(threadId);
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Hide the", "partial");
    yield* hears(ear, "Hide the", "paused");
    const outdated = yield* Queue.take(deciding);
    yield* hears(ear, "Hide the sidebar.", "paused");
    const question = yield* Queue.take(deciding);
    yield* Deferred.succeed(outdated, decisionAnswer("open_diff", false));
    yield* Deferred.succeed(question, decisionAnswer("sidebar_hide", false));
    yield* TestClock.adjust(0);
    expect(yield* stage.sidebarVisible(threadId)).toBe(false);
    expect((yield* orchestrator.getThreadProjection(threadId)).messages).toEqual([]);

    yield* hears(ear, "Hide the sidebar.");
    expect(yield* client.until("reply-audio-finished 1")).toEqual([
      "ready",
      "transcript-partial Hide the",
      "transcript-partial Hide the sidebar.",
      "transcript-final Hide the sidebar.",
      "reply-started 1",
      "reply-text 1 The sidebar is hidden.",
      "audio The sidebar is hidden.",
      "reply-audio-finished 1",
    ]);
    expect(Queue.sizeUnsafe(deciding)).toBe(0);
    expect((yield* stage.get(threadId)).revision).toBe(before.revision + 1);
    const { messages, runs } = yield* orchestrator.getThreadProjection(threadId);
    expect(messages.map(({ text }) => text)).toEqual([
      "Hide the sidebar.",
      "The sidebar is hidden.",
    ]);
    expect(runs).toEqual([]);
    expect(routed).toMatchObject([
      { route: "stage_only", status: "ok", usedEarlyAnswer: true, appliedEarly: true },
    ]);
  }).pipe(Effect.scoped, Effect.provide(Logger.layer([logger])));
});

it.effect("repeats no early change when the final text is another one", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, deciding, enableRouting, hearing, hears, open, stage, turns } =
      yield* makeHarness;
    yield* enableRouting;
    yield* stage.show(threadId, { kind: "diagram", source: "graph LR; A-->B", title: "Plan" });
    const client = yield* open(undefined, true);
    const ear = yield* Queue.take(hearing);
    const zoom = Effect.fnUntraced(function* (resumed: string) {
      yield* hears(ear, "Zoom in", "paused");
      yield* Deferred.succeed(yield* Queue.take(deciding), decisionAnswer("zoom_in", false));
      yield* TestClock.adjust(0);
      const { revision } = yield* stage.get(threadId);
      yield* hears(ear, resumed, "partial");
      return revision;
    });
    const zoomed = yield* zoom("Zoom in on");
    yield* hears(ear, "Zoom in on it.");
    yield* Deferred.succeed(yield* Queue.take(deciding), decisionAnswer("zoom_in", false));
    yield* client.until("audio The diagram is larger.");
    expect((yield* stage.get(threadId)).revision).toBe(zoomed);

    const enlarged = yield* zoom("Zoom in on the diagram and");
    expect(enlarged).toBe(zoomed + 1);
    const file = yield* stage.show(threadId, { kind: "file", path: "a.ts", pane: "new" });
    yield* hears(ear, "Zoom in on the diagram and then close the file.");
    yield* Deferred.succeed(
      yield* Queue.take(deciding),
      decisionAnswer("close_active_pane", false),
    );
    yield* client.until("audio Closed a.ts.");
    const closed = yield* stage.get(threadId);
    expect(closed).toMatchObject({
      revision: file.revision + 1,
      panes: [{ items: [{ kind: "diagram" }] }],
    });

    const mixed = yield* zoom("Zoom in and");
    yield* hears(ear, "Zoom in and explain it.");
    yield* Deferred.succeed(yield* Queue.take(deciding), decisionAnswer("zoom_in", true));
    const turn = yield* Queue.take(turns);
    const prompt = turn.input.message.text;
    expect(prompt).toContain("Zoom in and explain it.");
    expect(prompt).toContain("Zoomed to 125%. Zoomed to 150%.");
    expect(prompt.split("Zoomed to")).toHaveLength(4);
    expect((yield* stage.get(threadId)).revision).toBe(mixed);
    expect(mixed).toBe(closed.revision + 1);
    yield* turn.end("completed");
    yield* awaitRunEnd(turn);
    yield* hears(ear, "What should I run?");
    yield* Deferred.succeed(yield* Queue.take(deciding), decisionAnswer("none", true));
    expect((yield* Queue.take(turns)).input.message.text).not.toContain("Zoomed to");
  }).pipe(Effect.scoped),
);

it.effect("waits for the pane named after a pause before zooming", () =>
  Effect.gen(function* () {
    const { deciding, enableRouting, hearing, hears, open, stage } = yield* makeHarness;
    yield* enableRouting;
    yield* stage.show(threadId, { kind: "diagram", source: "graph LR; A-->B" });
    const before = yield* stage.show(threadId, { kind: "file", path: "app.ts", pane: "new" });
    const client = yield* open(undefined, true);
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Zoom in", "paused");
    yield* Deferred.succeed(yield* Queue.take(deciding), decisionAnswer("zoom_in", false));
    yield* TestClock.adjust(0);
    expect((yield* stage.get(threadId)).revision).toBe(before.revision);

    yield* hears(ear, "Zoom in on the code pane.");
    yield* Deferred.succeed(
      yield* Queue.take(deciding),
      decisionAnswer("make_bigger_pane_2", false),
    );
    yield* client.until("reply-audio-finished 1");
    const after = yield* stage.get(threadId);
    expect(after.scale).toBe(before.scale);
    expect(after.panes).toEqual([before.panes[0], { ...before.panes[1], scale: 1.25 }]);
  }).pipe(Effect.scoped),
);

it.effect("has a client scroll once, for the final text, and waits a second for it at most", () =>
  Effect.gen(function* () {
    const { deciding, enableRouting, hearing, hears, open, stage, turns } = yield* makeHarness;
    yield* enableRouting;
    yield* stage.show(threadId, { kind: "diff" });
    const asked = yield* Queue.unbounded<string>();
    let result: StageActionResult | undefined = { kind: "scroll", direction: "down", pane: 1 };
    yield* stage.actions.subscribe(threadId).pipe(
      Stream.runForEach(({ requestId }) => {
        Queue.offerUnsafe(asked, requestId);
        return result ? stage.actions.reply({ threadId, requestId, result }) : Effect.void;
      }),
      Effect.forkScoped({ startImmediately: true }),
    );
    const client = yield* open(undefined, true);
    const ear = yield* Queue.take(hearing);
    const decide = Effect.fnUntraced(function* (action: string) {
      yield* Deferred.succeed(yield* Queue.take(deciding), decisionAnswer(action, false));
      yield* TestClock.adjust(0);
    });
    for (const final of ["Scroll down.", "Scroll down a bit."]) {
      yield* hears(ear, "Scroll down.", "paused");
      yield* decide("stage_scroll_down");
      expect(Queue.sizeUnsafe(asked)).toBe(0);
      yield* hears(ear, final);
      if (final !== "Scroll down.") yield* decide("stage_scroll_down");
      yield* client.until("audio Scrolled.");
      expect(yield* Queue.takeAll(asked)).toHaveLength(1);
    }
    expect(Queue.sizeUnsafe(turns)).toBe(0);

    result = undefined;
    yield* hears(ear, "Scroll down.", "paused");
    yield* decide("stage_scroll_down");
    yield* hears(ear, "Scroll down.");
    yield* Queue.take(asked);
    yield* hears(ear, "Hide the sidebar.");
    yield* TestClock.adjust("1 second");
    expect((yield* Queue.take(turns)).input.message.text).toContain("Scroll down.");
    yield* decide("sidebar_hide");
    expect(yield* stage.sidebarVisible(threadId)).toBe(false);
    expect(Queue.sizeUnsafe(asked)).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("keeps what cannot be undone, and work for the agent, for the final text", () =>
  Effect.gen(function* () {
    const { deciding, enableRouting, hearing, hears, open, stage, turns } = yield* makeHarness;
    yield* enableRouting;
    const shown = yield* stage.show(threadId, { kind: "file", path: "src/a.ts" });
    const client = yield* open(undefined, true);
    const ear = yield* Queue.take(hearing);
    const pause = Effect.fnUntraced(function* (text: string, meaning: SpokenMeaning) {
      yield* hears(ear, text, "paused");
      yield* Deferred.succeed(yield* Queue.take(deciding), meaning);
      yield* TestClock.adjust(0);
      expect((yield* stage.get(threadId)).panes).toEqual(shown.panes);
      expect((yield* stage.get(threadId)).revision).toBe(shown.revision);
      expect(client.call.threadId).toBe(threadId);
      expect(Queue.sizeUnsafe(turns)).toBe(0);
    });
    yield* pause("Close this.", decisionAnswer("close_active_pane", false));
    yield* pause("Maximize it and explain it.", decisionAnswer("layout_stage", true));
    yield* hears(ear, "Maximize it and explain it.");
    expect((yield* Queue.take(turns)).input.message.text).toContain("Maximize it and explain it.");
    const { revision } = yield* stage.get(threadId);
    expect(revision).toBe(shown.revision + 1);
    yield* hears(ear, "Switch to Markets RS.", "paused");
    yield* Deferred.succeed(yield* Queue.take(deciding), { thread: "Markets RS" });
    yield* TestClock.adjust(0);
    expect(client.call.threadId).toBe(threadId);
    yield* hears(ear, "Switch to Markets RS.");
    yield* client.until(`switched ${otherThreadId}`);
    expect(Queue.sizeUnsafe(deciding)).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("asks nothing early behind an earlier request, and asks again when that failed", () =>
  Effect.gen(function* () {
    const { deciding, enableRouting, hearing, hears, open, stage, turns } = yield* makeHarness;
    yield* enableRouting;
    const client = yield* open(undefined, true);
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Mhm.", "paused");
    yield* hears(ear, "Explain the plan.");
    const first = yield* Queue.take(deciding);
    yield* hears(ear, "Hide the sidebar.", "paused");
    yield* client.until("transcript-partial Hide the sidebar.");
    yield* TestClock.adjust(0);
    expect(Queue.sizeUnsafe(deciding)).toBe(0);
    yield* Deferred.succeed(first, decisionAnswer("none", true));
    yield* Queue.take(turns);
    yield* hears(ear, "Hide the sidebar.");
    yield* Deferred.succeed(yield* Queue.take(deciding), decisionAnswer("sidebar_hide", false));
    yield* client.until("reply-audio-finished 1");

    yield* hears(ear, "Show the sidebar.", "paused");
    yield* Deferred.succeed(yield* Queue.take(deciding), new Response(null, { status: 500 }));
    yield* hears(ear, "Show the sidebar.");
    yield* Deferred.succeed(yield* Queue.take(deciding), decisionAnswer("sidebar_show", false));
    yield* client.until("audio The sidebar is open.");
    expect(yield* stage.sidebarVisible(threadId)).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect("applies a mixed request once and sends later requests in order", () =>
  Effect.gen(function* () {
    const { deciding, enableRouting, hearing, hears, open, orchestrator, stage, steers, turns } =
      yield* makeHarness;
    yield* enableRouting;
    const before = yield* stage.show(threadId, { kind: "file", path: "src/a.ts" });
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Maximize the Stage and explain the plan.");
    const first = yield* Queue.take(deciding);
    yield* hears(ear, "Mention the risks too.");
    yield* client.until("transcript-final Mention the risks too.");
    yield* TestClock.adjust(0);
    expect(Queue.sizeUnsafe(deciding)).toBe(0);

    yield* Deferred.succeed(first, decisionAnswer("layout_stage", true));
    const run = yield* Queue.take(turns);
    expect(run.input.message.text).toContain("Maximize the Stage and explain the plan.");
    const shown = yield* stage.get(threadId);
    expect(shown.revision).toBe(before.revision + 1);
    expect(shown.layout).toBe("stage");
    yield* Deferred.succeed(yield* Queue.take(deciding), decisionAnswer("none", true));
    const steer = yield* Queue.take(steers);
    expect(steer.message.text).toContain("Mention the risks too.");
    expect(steer.runId).toBe(run.input.runId);
    const { messages } = yield* orchestrator.getThreadProjection(threadId);
    expect(messages.map(({ id }) => id)).toEqual(client.rows.map(([, id]) => id));
  }).pipe(Effect.scoped),
);

it.effect.each(["timeout", "error"] as const)("sends exactly once on routing %s", (status) =>
  Effect.gen(function* () {
    const { deciding, enableRouting, hearing, hears, open, orchestrator, stage, turns } =
      yield* makeHarness;
    yield* enableRouting;
    const before = yield* stage.show(threadId, { kind: "file", path: "src/a.ts" });
    const client = yield* open();
    yield* hears(yield* Queue.take(hearing), "Maximize the Stage.");
    const upstream = yield* Queue.take(deciding);
    if (status === "timeout") yield* TestClock.adjust("600 millis");
    else yield* Deferred.succeed(upstream, new Response(null, { status: 500 }));
    const first = yield* Queue.take(turns);
    expect(first.input.message.text).toContain("Maximize the Stage.");
    expect((yield* stage.get(threadId)).revision).toBe(before.revision);
    yield* client.call.handle({ type: "stop" });
    const { messages, runs } = yield* orchestrator.getThreadProjection(threadId);
    expect(messages.map(({ id }) => id)).toEqual([first.input.message.messageId]);
    expect(runs.map(({ id }) => id)).toEqual([first.input.runId]);
  }).pipe(Effect.scoped),
);

it.effect("still hands off a mixed request if playback is interrupted while it routes", () =>
  Effect.gen(function* () {
    const { deciding, enableRouting, hearing, hears, open, orchestrator, stage, steers, turns } =
      yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Explain the plan.");
    const prior = yield* Queue.take(turns);
    yield* prior.write("a", "Here is the plan. ");
    yield* client.until("audio Here is the plan.");

    yield* enableRouting;
    yield* hears(ear, "Hide the sidebar and mention the risks.");
    const pending = yield* Queue.take(deciding);
    yield* client.interrupt(1);
    yield* client.until("reply-interrupted 1");

    yield* Deferred.succeed(pending, decisionAnswer("sidebar_hide", true));
    const steer = yield* Queue.take(steers);
    expect(steer.runId).toBe(prior.input.runId);
    expect(steer.message.text).toContain("Hide the sidebar and mention the risks.");
    expect(yield* stage.sidebarVisible(threadId)).toBe(false);
    yield* client.call.handle({ type: "stop" });
    const { messages } = yield* orchestrator.getThreadProjection(threadId);
    expect(messages.filter(({ role }) => role === "user").map(({ id }) => id)).toEqual([
      prior.input.message.messageId,
      steer.message.messageId,
    ]);
  }).pipe(Effect.scoped),
);

it.effect("sends a pending viewport request as work when the user ends the call", () =>
  Effect.gen(function* () {
    const { deciding, enableRouting, hearing, hears, open, orchestrator, stage, turns } =
      yield* makeHarness;
    yield* enableRouting;
    const before = yield* stage.get(threadId);
    const client = yield* open();
    yield* hears(yield* Queue.take(hearing), "Hide the sidebar.");
    const pending = yield* Queue.take(deciding);
    yield* client.call.handle({ type: "stop" });
    yield* Deferred.succeed(pending, decisionAnswer("sidebar_hide", false));
    const turn = yield* Queue.take(turns);
    expect(turn.input.message.text).toContain("Hide the sidebar.");
    expect((yield* stage.get(threadId)).revision).toBe(before.revision);
    expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(1);
  }).pipe(Effect.scoped),
);

it.effect("hands off a pending decision on takeover and keeps sending after five seconds", () =>
  Effect.gen(function* () {
    const {
      deciding,
      enableRouting,
      hearing,
      hears,
      open,
      orchestrator,
      script,
      stage,
      steers,
      turns,
    } = yield* makeHarness;
    yield* enableRouting;
    const before = yield* stage.get(threadId);
    const client = yield* open();
    yield* hears(yield* Queue.take(hearing), "Hide the sidebar.");
    const pending = yield* Queue.take(deciding);
    const sending = yield* Deferred.make<void>();
    const releaseSend = yield* Deferred.make<void>();
    // A failure above leaves nothing waiting for it.
    yield* Effect.addFinalizer(() => Deferred.succeed(releaseSend, undefined));
    script.send = Deferred.succeed(sending, undefined).pipe(
      Effect.andThen(Deferred.await(releaseSend)),
    );
    const takingOver = yield* open({ ...start, attemptId: otherAttemptId }).pipe(Effect.forkScoped);
    yield* Deferred.await(sending);
    yield* client.until("closed");
    yield* Deferred.succeed(pending, decisionAnswer("sidebar_hide", false));
    yield* TestClock.adjust("5 seconds");
    const replacement = yield* Fiber.join(takingOver);
    yield* replacement.until("ready");

    yield* hears(yield* Queue.take(hearing), "Explain the plan.");
    yield* replacement.until("transcript-final Explain the plan.");
    yield* TestClock.adjust(0);
    expect(Queue.sizeUnsafe(deciding)).toBe(0);
    script.send = Effect.void;
    yield* Deferred.succeed(releaseSend, undefined);
    const first = yield* Queue.take(turns);
    expect(first.input.message.text).toContain("Hide the sidebar.");
    yield* Deferred.succeed(yield* Queue.take(deciding), decisionAnswer("none", true));
    const second = yield* Queue.take(steers);
    expect(second.message.text).toContain("Explain the plan.");
    expect((yield* stage.get(threadId)).revision).toBe(before.revision);
    const { messages } = yield* orchestrator.getThreadProjection(threadId);
    expect(messages.map(({ id }) => id)).toEqual([
      first.input.message.messageId,
      second.message.messageId,
    ]);
  }).pipe(Effect.scoped),
);

it.effect("sends a pending decision when a connection drops", () =>
  Effect.gen(function* () {
    const { deciding, enableRouting, hearing, hears, open, orchestrator, stage, turns } =
      yield* makeHarness;
    yield* enableRouting;
    const before = yield* stage.get(threadId);
    const client = yield* open();
    yield* hears(yield* Queue.take(hearing), "Hide the sidebar.");
    const pending = yield* Queue.take(deciding);
    yield* Scope.close(client.scope, Exit.void);
    yield* Deferred.succeed(pending, decisionAnswer("sidebar_hide", false));
    const sent = yield* Queue.take(turns);
    expect(sent.input.message.text).toContain("Hide the sidebar.");
    const again = yield* open({ ...start, rejoinOf: client.call.callId });
    yield* again.until("ready");
    expect((yield* stage.get(threadId)).revision).toBe(before.revision);
    expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(1);
  }).pipe(Effect.scoped),
);

it.effect("replays an unheard confirmation on rejoin and retires it after playback", () =>
  Effect.gen(function* () {
    const { deciding, enableRouting, hearing, hears, open, orchestrator, stage, turns } =
      yield* makeHarness;
    yield* enableRouting;
    const before = yield* stage.get(threadId);
    const client = yield* open();
    yield* hears(yield* Queue.take(hearing), "Hide the sidebar.");
    yield* Deferred.succeed(yield* Queue.take(deciding), decisionAnswer("sidebar_hide", false));
    yield* client.until("reply-audio-finished 1");
    yield* Scope.close(client.scope, Exit.void);

    const rejoined = yield* open({ ...start, rejoinOf: client.call.callId });
    yield* Queue.take(hearing);
    expect(yield* rejoined.until("reply-audio-finished 1")).toContain(
      "audio The sidebar is hidden.",
    );
    yield* rejoined.played(1);
    yield* Scope.close(rejoined.scope, Exit.void);

    const again = yield* open({ ...start, rejoinOf: rejoined.call.callId });
    yield* hears(yield* Queue.take(hearing), "Explain the plan.");
    yield* Deferred.succeed(yield* Queue.take(deciding), decisionAnswer("none", true));
    const turn = yield* Queue.take(turns);
    yield* turn.write("a", "Here is the plan.", { done: true });
    const frames = yield* again.until("audio Here is the plan.");
    expect(frames).not.toContain("audio The sidebar is hidden.");
    expect((yield* stage.get(threadId)).revision).toBe(before.revision + 1);
    const { messages, runs } = yield* orchestrator.getThreadProjection(threadId);
    expect(runs.map(({ id }) => id)).toEqual([turn.input.runId]);
    expect(messages.filter(({ runId }) => runId === null)).toHaveLength(2);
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
    const { awaitRunEnd, hearing, hears, open, steers, turns } = yield* makeHarness;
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
      const { callId: _, delivery, end, model, unheardReason, ...rest } = yield* Queue.take(logged);
      expect({ delivery, end }).toEqual(ended);
      expect({ model, unheardReason }).toEqual({ model: "codex-model", unheardReason: null });
      const { threadId: loggedThreadId, ...measured } = rest;
      expect(loggedThreadId).toBe(threadId);
      expect(Object.values(measured).every(Number.isInteger)).toBe(true);
    }

    yield* hears(ear, "Walk me through it.");
    const presented = yield* Queue.take(turns);
    yield* client.call
      .present((say) => say("Step one.").pipe(Effect.asVoid), { answers: presented.input.runId })
      .pipe(Effect.forkScoped);
    yield* client.until("audio Step one.");
    yield* presented.end("completed");
    expect(yield* Queue.take(logged)).toMatchObject({
      end: "completed",
      speechEndToFirstTextMs: null,
      speechEndToFirstAudioMs: expect.any(Number),
      unheardReason: "unconfirmed",
    });

    yield* client.played(3);
    yield* hears(ear, "Never mind.");
    const silent = yield* Queue.take(turns);
    yield* silent.end("completed");
    expect(yield* Queue.take(logged)).toMatchObject({
      end: "completed",
      unheardReason: "no_text",
    });
    yield* awaitRunEnd(silent);
    yield* client.until("reply-audio-finished 5");
    yield* client.played(5);

    yield* hears(ear, "Once more.");
    yield* (yield* Queue.take(turns)).write("a", "Step one. ");
    yield* client.until("audio Step one.");
    yield* client.call.handle({
      type: "interrupt",
      replyId: `${client.call.callId}:reply:6`,
      playedMs: 0,
    });
    expect(yield* Queue.take(logged)).toMatchObject({
      speechEndToFirstAudioMs: expect.any(Number),
      unheardReason: "talked_over",
    });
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
    yield* client.call.handle({ type: "mute-replies", muted: true });
    expect(yield* ask("Now clean up the tags.")).toBe("approval-required");

    yield* client.call.handle({ type: "configure", threadId, runConfig });
    expect(yield* ask("And the stashes.")).toBe("full-access");
  }).pipe(Effect.scoped),
);

it.effect("comes back by itself with the thread's permissions and the model picked for it", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, orchestrator, turns } = yield* makeHarness;
    const picked = {
      ...start.runConfig,
      modelSelection: selection("claude"),
      runtimeMode: "full-access",
    } as const;
    const client = yield* open({ ...start, runConfig: picked });
    yield* Queue.take(hearing);
    const { thread } = yield* orchestrator.getThreadProjection(threadId);
    expect([thread.modelSelection, thread.runtimeMode]).toEqual([
      selection("codex"),
      "full-access",
    ]);
    yield* Scope.close(client.scope, Exit.void);
    yield* setRuntimeMode(orchestrator, "approval-required");

    const { runConfig: _, ...back } = start;
    const lostAgain = yield* open({ ...back, rejoinOf: client.call.callId });
    yield* Queue.take(hearing);
    yield* Scope.close(lostAgain.scope, Exit.void);
    yield* open({ ...back, rejoinOf: lostAgain.call.callId }, true);
    yield* hears(yield* Queue.take(hearing), "Clean up the branch.");
    const { input } = yield* Queue.take(turns);
    expect([input.modelSelection, input.runtimePolicy.runtimeMode]).toEqual([
      selection("claude"),
      "approval-required",
    ]);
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
    const release = yield* Deferred.make<void>();
    script.send = Queue.offer(sending, undefined).pipe(Effect.andThen(Deferred.await(release)));
    yield* hears(ear, "And push it.");
    yield* Queue.take(sending);
    yield* Scope.close(client.scope, Exit.void).pipe(Effect.forkScoped({ startImmediately: true }));

    script.send = Effect.void;
    yield* open({
      ...start,
      runConfig: { ...runConfig, runtimeMode: "approval-required" },
      rejoinOf: client.call.callId,
    });
    yield* Deferred.succeed(release, undefined);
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

it.effect("only acknowledges an interruption of a reply that has failed since", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, turns, voices } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    const voice = yield* Queue.take(voices);
    yield* hears(ear, "Tell me a story.");
    const story = yield* Queue.take(turns);
    yield* story.write("a", "Once upon a time. ");
    yield* client.until("audio Once upon a time.");
    yield* Queue.fail(voice.events, lost);
    yield* client.until("reply-interrupted 1");
    yield* story.write("b", "It goes on elsewhere.", { done: true });
    yield* client.until("reply-audio-finished 2");
    yield* client.interrupt(1);
    yield* story.write("c", "The end.", { done: true });
    const frames = yield* client.until("reply-audio-finished 3");
    expect(frames.filter((line) => line.startsWith("reply-interrupted"))).toEqual([
      "reply-interrupted 1",
    ]);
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

it.effect.each([
  {
    name: "ordinary failure",
    failure: undefined,
    notice: "Sorry, that request failed. The details are in the thread. You can ask again.",
  },
  {
    name: "gateway rate limit",
    failure: {
      class: "provider_error",
      message:
        '429: {"message":"Tokens per minute limit exceeded - too many tokens processed.","type":"too_many_tokens_error","param":"quota","code":"token_quota_exceeded"}',
      code: null,
      retryable: false,
    },
    notice: "The model hit its rate limit. Choose another one to keep going.",
  },
] as const)("reports $name and answers the next request", ({ failure, notice }) =>
  Effect.gen(function* () {
    const { hearing, hears, open, turns } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Summarize it.");
    yield* (yield* Queue.take(turns)).end("failed", failure);
    const failed = yield* client.until("reply-audio-finished 1");
    expect(failed.filter((line) => line.startsWith("error"))).toHaveLength(1);
    expect(failed.join(" ")).toContain(`audio ${notice.split(". ")[0]}.`);
    expect(failed).toContain(`error ${notice}`);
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

const approvalOf = Effect.fnUntraced(function* ({ input }: Pick<ModelTurn, "input">) {
  return {
    type: "runtime_request.updated",
    driver: input.providerThread.driver,
    threadId: input.threadId,
    runtimeRequest: {
      id: RuntimeRequestId.make("request-1"),
      nodeId: input.rootNodeId,
      providerTurnId: ProviderTurnId.make(`turn:${input.attemptId}`),
      nativeRequestRef: null,
      kind: "command",
      status: "pending",
      responseCapability: { type: "message" },
      createdAt: yield* DateTime.now,
      resolvedAt: null,
    },
  } satisfies ProviderAdapter.ProviderAdapterEvent;
});

it.effect("says that a turn waits for the user", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, turns } = yield* makeHarness;
    const client = yield* open();
    yield* hears(yield* Queue.take(hearing), "Delete the branch.");
    const turn = yield* Queue.take(turns);
    // Not finished, which must not hold back the notice.
    yield* turn.write("a", "One moment. ");
    yield* turn.emit(yield* approvalOf(turn));
    yield* client.until("audio I need your approval in the thread before I can go on.");
  }).pipe(Effect.scoped),
);

/** Queues what the user types, or T3's word to the agent that a task it had started is finished. */
const sendTyped = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  id: string,
  by: "user" | "task",
) =>
  orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(id),
    threadId,
    messageId: MessageId.make(id),
    text: "Read the result.",
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    ...(by === "user"
      ? { createdBy: "user", creationSource: "web" }
      : {
          origin: "wake",
          createdBy: "agent",
          creationSource: "server",
          notification: {
            source: { kind: "delegated_task", taskIds: [] },
            outcome: "completed",
            summary: "Delegated task finished",
          },
        }),
  });

const answerWith = Effect.fnUntraced(function* <E>(
  turn: ModelTurn,
  text: string,
  awaitRunEnd: (turn: ModelTurn) => Effect.Effect<unknown, E>,
) {
  yield* turn.write("a", text, { done: true });
  yield* turn.end("completed");
  yield* awaitRunEnd(turn);
});

it.effect.each([
  "the user talks",
  "an answer comes",
  "a presentation begins",
  "it sounds",
] as const)("lets everything go before a task's result when %s", (when) =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, orchestrator, script, turns } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Start a review.");
    yield* answerWith(yield* Queue.take(turns), "It runs.", awaitRunEnd);
    yield* client.until("reply-audio-finished 1");
    yield* sendTyped(orchestrator, "task", "task");
    yield* answerWith(yield* Queue.take(turns), "It found nothing.", awaitRunEnd);
    yield* hears(ear, "And the tests?");
    const tests = yield* Queue.take(turns);
    yield* client.until("transcript-final And the tests?");
    yield* client.played(1);
    const voice = yield* Deferred.make<void>();
    if (when !== "it sounds") script.audio = Deferred.await(voice);
    yield* TestClock.adjust("8 seconds");
    const report = (reply: number) => [
      `reply-started ${reply}`,
      `reply-text ${reply} It found nothing.`,
      "audio It found nothing.",
      `reply-audio-finished ${reply}`,
    ];
    const answer = [
      "reply-started 3",
      "reply-text 3 They pass.",
      "audio They pass.",
      "reply-audio-finished 3",
    ];

    if (when === "the user talks") {
      yield* hears(ear, "Well", "partial");
      yield* client.until("transcript-partial Well");
      yield* Deferred.succeed(voice, undefined);
      yield* TestClock.adjust("10 seconds");
      yield* hears(ear, "", "partial");
      expect(yield* client.until("transcript-partial ")).toEqual(["transcript-partial "]);
      yield* TestClock.adjust("8 seconds");
      expect(yield* client.until("reply-audio-finished 3")).toEqual(report(3));
      return;
    }
    if (when === "a presentation begins") {
      const presenting = yield* client.call
        .present((say) => say("Step one.").pipe(Effect.asVoid))
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(voice, undefined);
      expect(yield* client.until("reply-audio-finished 3")).toContain("audio Step one.");
      yield* client.played(3);
      yield* Fiber.join(presenting);
    } else {
      if (when === "it sounds")
        expect(yield* client.until("reply-audio-finished 2")).toEqual(report(2));
      yield* answerWith(tests, "They pass.", awaitRunEnd);
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(voice, undefined);
      if (when === "it sounds") {
        yield* client.interrupt(2);
        expect(yield* client.until("reply-audio-finished 3")).toEqual([
          "reply-interrupted 2",
          ...answer,
        ]);
        return;
      }
      expect(yield* client.until("reply-audio-finished 3")).toEqual(answer);
      yield* client.played(3);
    }
    yield* TestClock.adjust("8 seconds");
    expect(yield* client.until("reply-audio-finished 4")).toEqual(report(4));
  }).pipe(Effect.scoped),
);

it.effect("says the latest report of a finished task once nobody talks, and no typed answer", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, orchestrator, turns } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    const runTurn = (text: string) =>
      Effect.flatMap(Queue.take(turns), (turn) => answerWith(turn, text, awaitRunEnd));
    const send = (id: string, by: "user" | "task") => sendTyped(orchestrator, id, by);
    yield* hears(ear, "Start two reviews.");
    yield* runTurn("Both are running.");
    yield* client.until("reply-audio-finished 1");
    yield* send("task-1", "task");
    yield* runTurn("The first review found nothing.");
    yield* send("task-2", "task");
    yield* runTurn("The second review found **two** issues.");
    yield* TestClock.adjust("10 seconds");
    yield* hears(ear, "Hm, wait", "partial");
    yield* client.played(1);
    yield* TestClock.adjust("10 seconds");
    yield* hears(ear, "", "partial");
    expect(yield* client.until("transcript-partial ")).toEqual([
      "transcript-partial Hm, wait",
      "transcript-partial ",
    ]);
    yield* TestClock.adjust("1 second");
    expect(yield* client.until("reply-audio-finished 2")).toEqual([
      "reply-started 2",
      "reply-text 2 The second review found two issues.",
      "audio The second review found two issues.",
      "reply-audio-finished 2",
    ]);
    yield* client.played(2);

    yield* send("typed", "user");
    yield* runTurn("You typed this.");
    yield* TestClock.adjust("10 seconds");
    yield* client.call.handle({ type: "ping" });
    expect(yield* client.until("pong")).toEqual(["pong"]);
  }).pipe(Effect.scoped),
);

it.effect.each([
  "works",
  "answers just then",
  "works for a reader",
  "waits for approval",
  "works on what the user typed",
] as const)("says once that the agent still works, if it %s", (state) =>
  Effect.gen(function* () {
    const { hearing, hears, open, orchestrator, script, steers, turns } = yield* makeHarness;
    const client = yield* open({ ...start, repliesMuted: state === "works for a reader" });
    const ear = yield* Queue.take(hearing);
    yield* TestClock.adjust("10 seconds");
    yield* hears(ear, "Fix the bug.");
    const turn = yield* Queue.take(turns);
    yield* client.until("transcript-final Fix the bug.");
    if (state === "works on what the user typed") {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("typed"),
        threadId,
        messageId: MessageId.make("typed"),
        text: "List the files.",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: turn.input.runId },
        createdBy: "user",
        creationSource: "web",
      });
      const { message, providerThread, runId } = yield* Queue.take(steers);
      yield* turn.emit({
        type: "steer.updated",
        driver: providerThread.driver,
        threadId,
        runId,
        messageId: message.messageId,
        status: "completed",
        atPromptStart: true,
      });
    }
    if (state === "waits for approval") {
      yield* turn.emit(yield* approvalOf(turn));
      yield* client.until("reply-audio-finished 1");
      yield* client.played(1);
    }
    yield* TestClock.adjust("6 seconds");
    yield* client.call.handle({ type: "ping" });
    expect(yield* client.until("pong")).toEqual(["pong"]);
    // Its voice is not ready when the answer comes.
    if (state === "answers just then")
      script.audio = Effect.suspend(() => {
        script.audio = Effect.void;
        return Effect.never;
      });
    yield* TestClock.adjust("2 seconds");
    if (state === "works") {
      expect(yield* client.until("reply-audio-finished 1")).toContain("audio Still working.");
      yield* client.played(1);
    }
    if (state !== "answers just then") {
      yield* TestClock.adjust("1 minute");
      yield* client.call.handle({ type: "ping" });
      expect(yield* client.until("pong")).toEqual(["pong"]);
      return;
    }
    yield* turn.write("a", "It is fixed.", { done: true });
    expect(yield* client.until("reply-audio-finished 2")).toEqual([
      "reply-started 2",
      "reply-text 2 It is fixed.",
      "audio It is fixed.",
      "reply-audio-finished 2",
    ]);
  }).pipe(Effect.scoped),
);

it.effect.each(["project", "policy", "permissions"] as const)(
  "goes on with the thread's own model when the one for calls cannot be used (%s)",
  (why) =>
    Effect.gen(function* () {
      const { hearing, hears, open, orchestrator, settings, turns } = yield* makeHarnessWith(
        why === "policy"
          ? {
              organization: "Example",
              lockedSettings: [],
              limits: { providers: { allowedDrivers: [ProviderDriverKind.make("codex")] } },
            }
          : undefined,
      );
      const { projectId } = (yield* orchestrator.getThreadProjection(threadId)).thread;
      if (why === "project")
        yield* settings.updateSettings({
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: { [selection("claude").instanceId]: { enabled: false } },
            },
          },
        });
      yield* settings.updateSettings({ liveVoiceAgentModelSelection: selection("claude") });
      const client = yield* open(
        why === "permissions"
          ? { ...start, runConfig: { ...start.runConfig, runtimeMode: "full-access" } }
          : start,
      );
      yield* hears(yield* Queue.take(hearing), "Run the tests.");
      expect((yield* Queue.take(turns)).input.modelSelection).toEqual(selection("codex"));
      expect((yield* client.until("transcript-final Run the tests.")).filter(isPick)).toEqual([]);
      const reason =
        why === "permissions"
          ? "can't run with this thread's permissions"
          : "isn't available for this thread";
      expect(yield* chatOn(orchestrator, threadId)).toEqual([
        expect.stringContaining(reason),
        "Run the tests.",
      ]);
    }).pipe(Effect.scoped),
);

it.effect("steers a correction into the turn running on the coding agent for calls", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, settings, turns, steers } = yield* makeHarness;
    yield* settings.updateSettings({ liveVoiceAgentModelSelection: selection("codex") });
    yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Run the tests.");
    const turn = yield* Queue.take(turns);
    yield* hears(ear, "Stop, only the unit tests.");
    const correction = yield* Queue.take(steers);
    expect(correction.runId).toBe(turn.input.runId);
    expect(correction.message.text).toContain("Stop, only the unit tests.");
  }).pipe(Effect.scoped),
);

it.effect.each(["running", "failed"] as const)(
  "uses the coding agent for calls only after the open question's run ends (%s)",
  (status) =>
    Effect.gen(function* () {
      const { awaitRunEnd, hearing, hears, open, settings, turns, steers, orchestrator } =
        yield* makeHarness;
      const client = yield* open();
      const ear = yield* Queue.take(hearing);
      yield* hears(ear, "List the branches.");
      const turn = yield* Queue.take(turns);
      yield* turn.write("a", "One moment. ");
      const question = RuntimeRequestId.make("voice-question");
      yield* turn.emit({
        type: "runtime_request.updated",
        driver: turn.input.providerThread.driver,
        threadId,
        runtimeRequest: {
          id: question,
          nodeId: turn.input.rootNodeId,
          providerTurnId: ProviderTurnId.make(`turn:${turn.input.attemptId}`),
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: yield* DateTime.now,
          resolvedAt: null,
        },
      });
      const notice = yield* client.until(
        "audio I have a question for you. Please answer it in the thread.",
      );
      const reply = Number(
        notice.findLast((line) => line.startsWith("reply-started "))?.split(" ")[1],
      );
      yield* client.until(`reply-audio-finished ${reply}`);
      for (let played = 1; played <= reply; played++) yield* client.played(played);
      if (status === "failed") {
        yield* turn.end("failed", {
          class: "usage_limit",
          code: null,
          message: "Allowance depleted.",
          retryable: false,
        });
        yield* awaitRunEnd(turn);
        expect(
          (yield* orchestrator.getThreadProjection(threadId)).runtimeRequests.find(
            ({ id }) => id === question,
          )?.status,
        ).toBe("pending");
        yield* client.until(`reply-audio-finished ${reply + 1}`);
        yield* client.played(reply + 1);
      }
      yield* settings.updateSettings({ liveVoiceAgentModelSelection: selection("claude") });
      yield* open();
      yield* hears(yield* Queue.take(hearing), "Only the merged ones.");
      if (status === "running") {
        expect((yield* Queue.take(steers)).message.text).toContain("Only the merged ones.");
      } else {
        const retry = yield* Queue.take(turns);
        expect(retry.input.modelSelection).toEqual(selection("claude"));
      }
      const projection = yield* orchestrator.getThreadProjection(threadId);
      expect(projection.runtimeRequests.find(({ id }) => id === question)?.status).toBe("resolved");
      expect(projection.runs.filter(({ status }) => status === "queued")).toHaveLength(0);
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

it.effect.each([false, true])(
  "stops a presentation at the first real word before the request is final (routing %s)",
  (fast) =>
    Effect.gen(function* () {
      const { deciding, enableRouting, hearing, hears, open, turns } = yield* makeHarness;
      if (fast) yield* enableRouting;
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
      yield* TestClock.adjust("20 seconds");
      expect(Queue.sizeUnsafe(deciding)).toBe(0);
      yield* hears(ear, "Wait, what is that box?");
      if (fast) yield* Deferred.succeed(yield* Queue.take(deciding), decisionAnswer("none", true));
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
    const client = yield* open({ ...start, speechLanguage: "de" });
    const ear = yield* Queue.take(hearing);
    expect(ear.language).toBe("de");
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
    expect(secondEar.language).toBe("de");
    yield* hears(secondEar, "Go on, please.");
    yield* client.until("transcript-final Go on, please.");
    script.refuseHearing = true;
    yield* Queue.fail(secondEar.events, lost);
    yield* client.until("closed The connection to ElevenLabs was lost.");
    yield* client.ended;
  }).pipe(Effect.scoped),
);

it.effect("keeps the project's speech provider for the whole call after settings change", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, settings, turns, voices } = yield* makeHarness;
    const projectId = ProjectId.make("project-voice");
    yield* settings.updateSettings({
      liveVoiceStreamingSpeechProvider: "elevenlabs",
      projectSettingsOverrides: { [projectId]: { liveVoiceStreamingSpeechProvider: "openai" } },
    });
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* client.until("ready");
    const voice = yield* Queue.take(voices);
    expect(ear.provider).toBe("openai");
    expect(voice.provider).toBe("openai");

    yield* settings.updateSettings({
      projectSettingsOverrides: { [projectId]: { liveVoiceStreamingSpeechProvider: "elevenlabs" } },
    });
    yield* Queue.fail(voice.events, lost);
    yield* Deferred.await(voice.closed);
    yield* hears(ear, "Tell me a story.");
    const turn = yield* Queue.take(turns);
    yield* turn.write("story", "Once upon a time.", { done: true });
    const reopened = yield* Queue.take(voices);
    expect(reopened.provider).toBe("openai");
    yield* client.until("audio Once upon a time.");
    yield* client.call.handle({ type: "stop" });
    yield* client.until("closed");

    const next = yield* open();
    yield* next.until("ready");
    expect((yield* Queue.take(hearing)).provider).toBe("elevenlabs");
    expect((yield* Queue.take(voices)).provider).toBe("elevenlabs");
  }).pipe(Effect.scoped),
);

it.effect("tells the user when the saved key or its account keeps a reply from being spoken", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, script, turns, voices } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* client.until("ready");
    const voice = yield* Queue.take(voices);
    yield* hears(ear, "Tell me a story.");
    const turn = yield* Queue.take(turns);
    yield* turn.write("open", "Once upon a time. ");
    yield* client.until("audio Once upon a time.");
    yield* Queue.fail(voice.events, new StreamingSpeechKeyRejectedError({ provider: "openai" }));
    yield* Deferred.await(voice.closed);

    const cause = new Error("sk-secret was refused");
    script.refuseSpeaking = [
      new StreamingSpeechKeyMissingError({ provider: "openai" }),
      new StreamingSpeechKeyUnreadableError({ provider: "openai", cause }),
      new StreamingSpeechLimitError({ provider: "openai", limit: "quota" }),
      new StreamingSpeechProviderError({ provider: "openai", code: "request_failed" }),
    ];
    for (const id of ["a", "b", "c", "d"]) yield* turn.write(id, "Not spoken.", { done: true });
    yield* turn.write("last", "The end.", { done: true });
    const got = yield* client.until("audio The end.");
    expect(got.filter((line) => line.startsWith("error"))).toEqual([
      "error OpenAI rejected the saved API key. Replace it in Settings → Voice.",
      "error No OpenAI API key is saved for streaming speech. Add one in Settings → Voice.",
      "error The saved OpenAI API key could not be read. Check the key or its secret reference in Settings → Voice.",
      "error The OpenAI account has no credit left. Check your OpenAI billing or choose another provider in Settings → Voice.",
      "error Part of the reply could not be spoken. All of it is in the thread.",
    ]);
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
      const { awaitRunEnd, hearing, hears, open, service, turns, voice } = yield* makeHarness;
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
      const refused = yield* Effect.flip(voice.openStreaming(back));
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
    const { script, voice, voices } = yield* makeHarness;
    const call = yield* voice.openStreaming(start);
    const { events } = yield* Queue.take(voices);
    const megabyte = 1024 * 1024;
    let offered = 0;
    const flowing = yield* Deferred.make<void>();
    script.audio = Queue.offer(events, {
      type: "audio",
      contextId: "context-1",
      pcm: new Uint8Array(megabyte),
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

    const firstAudio = yield* Deferred.make<void>();
    const collecting = yield* call.frames.pipe(
      Stream.tap((frame) =>
        frame instanceof Uint8Array ? Deferred.succeed(firstAudio, undefined) : Effect.void,
      ),
      Stream.takeUntil(
        (frame) => !(frame instanceof Uint8Array) && frame.type === "reply-audio-finished",
      ),
      Stream.runFold(
        () => 0,
        (sum, frame) => sum + (frame instanceof Uint8Array ? frame.byteLength : 0),
      ),
      Effect.forkScoped,
    );
    yield* Deferred.await(firstAudio);
    yield* TestClock.adjust("8 minutes");
    expect(yield* Fiber.join(collecting)).toBe(20 * megabyte + "A long story.".length);
  }).pipe(Effect.scoped),
);

it.effect("paces a long streaming reply and lets an interruption through immediately", () =>
  Effect.gen(function* () {
    const { hearing, hears, script, voice, voices } = yield* makeHarness;
    const call = yield* voice.openStreaming(start);
    const { events } = yield* Queue.take(voices);
    const pcm = new Uint8Array(STREAMING_VOICE_REPLY_SAMPLE_RATE * 2);
    script.audio = Queue.offer(events, {
      type: "audio",
      contextId: "context-1",
      pcm,
      words: [],
    }).pipe(Effect.repeat({ times: 19 }));

    const sent: Array<StreamingVoiceEvent> = [];
    const burst = yield* Deferred.make<void>();
    let bytes = 0;
    yield* call.frames.pipe(
      Stream.runForEach((frame) =>
        Effect.sync(() => {
          if (frame instanceof Uint8Array) {
            bytes += frame.byteLength;
            if (bytes >= 10 * pcm.byteLength) Deferred.doneUnsafe(burst, Effect.void);
          } else sent.push(frame);
        }),
      ),
      Effect.forkScoped,
    );
    yield* call.present((say) => say("A long story.").pipe(Effect.asVoid)).pipe(Effect.forkScoped);
    yield* Deferred.await(burst);
    yield* TestClock.adjust(0);
    const replyId = `${call.callId}:reply:1`;
    expect.soft(bytes).toBe(10 * pcm.byteLength);

    yield* TestClock.adjust("1 second");
    expect.soft(bytes).toBe(11 * pcm.byteLength);

    yield* hears(yield* Queue.take(hearing), "Tell me something else.", "partial");
    yield* TestClock.adjust(0);
    expect(sent.at(-1)).toMatchObject({ type: "transcript-partial" });
    yield* call.handle({ type: "interrupt", replyId, playedMs: 1_000 });
    yield* TestClock.adjust(0);
    expect(sent.at(-1)).toEqual({ type: "reply-interrupted", replyId });
    expect(bytes).toBe(11 * pcm.byteLength);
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

it.effect(
  "tells why stricter permissions must wait for the turn, and sends nothing until then",
  () =>
    Effect.gen(function* () {
      const { awaitRunEnd, hearing, hears, open, orchestrator, turns } = yield* makeHarness;
      const runConfig = {
        ...start.runConfig,
        modelSelection: selection("claude"),
        runtimeMode: "full-access",
      } as const;
      const client = yield* open({ ...start, runConfig });
      const ear = yield* Queue.take(hearing);
      yield* hears(ear, "Read the plan.");
      const first = yield* Queue.take(turns);
      expect(first.input.runtimePolicy.runtimeMode).toBe("full-access");
      yield* client.call.handle({
        type: "configure",
        threadId,
        runConfig: { ...runConfig, runtimeMode: "approval-required" },
      });
      const notice =
        "The agent is still working with the old permissions. Stop it, or ask again when it's done.";
      for (const [reply, request] of ["Clean up the files.", "Clean up, please."].entries()) {
        yield* hears(ear, request);
        const heard = yield* client.until(`reply-audio-finished ${reply + 1}`);
        expect(heard.filter((line) => /^(error|audio) /.test(line))).toEqual([
          `error ${notice}`,
          `audio ${notice}`,
        ]);
        yield* client.played(reply + 1);
      }
      const { messages, runs } = yield* orchestrator.getThreadProjection(threadId);
      expect(runs).toHaveLength(1);
      expect(messages.filter(({ runId }) => runId === null).map(({ text }) => text)).toEqual([
        "Clean up the files.",
        "Clean up, please.",
      ]);
      yield* first.end("completed");
      yield* awaitRunEnd(first);
      yield* hears(ear, "Now clean up the files.");
      const second = yield* Queue.take(turns);
      expect(second.input.message.text).toContain("Now clean up the files.");
      expect(second.input.runtimePolicy.runtimeMode).toBe("approval-required");
    }).pipe(Effect.scoped),
);

it.effect("lets looser permissions wait for the turn without holding up a request", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, orchestrator, turns } = yield* makeHarness;
    const runConfig = { ...start.runConfig, modelSelection: selection("claude") };
    const client = yield* open({ ...start, runConfig });
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Read the plan.");
    const first = yield* Queue.take(turns);
    yield* client.call.handle({
      type: "configure",
      threadId,
      runConfig: { ...runConfig, runtimeMode: "full-access" },
    });
    const loosened = yield* orchestrator
      .streamStoredEventsFrom({ threadId, eventType: "thread.runtime-mode-updated" })
      .pipe(Stream.runHead, Effect.forkScoped);
    yield* hears(ear, "And the risks.");
    yield* orchestrator.streamStoredEventsFrom({ threadId, eventType: "run.created" }).pipe(
      Stream.takeUntil(
        ({ event }) => event.type === "run.created" && event.payload.status === "queued",
      ),
      Stream.runDrain,
    );
    yield* first.end("completed");
    const second = yield* Queue.take(turns);
    expect(second.input.message.text).toContain("And the risks.");
    yield* second.end("completed");
    yield* awaitRunEnd(second);
    // Nobody has to say or change anything for it.
    expect(Option.getOrThrow(yield* Fiber.join(loosened)).event.payload).toMatchObject({
      runtimeMode: "full-access",
    });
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

it.effect.each(["codex_live", "streaming"] as const)(
  "keeps the stricter mode of a call that takes over when a %s call's own update comes late",
  (engine) =>
    Effect.gen(function* () {
      const { awaitRunEnd, emitRealtime, hearing, hears, open, orchestrator, script, ...harness } =
        yield* makeHarness;
      const { realtimeThreads, turns, voice } = harness;
      const strict = start.runConfig;
      const loose = { ...strict, runtimeMode: "full-access" } as const;
      const startCodex = (dialId: string, handoffConfig: typeof strict | typeof loose) =>
        voice.start({ threadId, attemptId: dialId, offerSdp: "test offer", handoffConfig });
      const askCodex = Effect.fnUntraced(function* (request: string) {
        yield* emitRealtime({
          type: "item",
          threadId: yield* Queue.take(realtimeThreads),
          item: { type: "handoff_request", handoff_id: request, input_transcript: request },
        });
        return yield* Queue.take(turns);
      });
      const loosened = orchestrator
        .streamStoredEventsFrom({ threadId, eventType: "thread.runtime-mode-updated" })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "thread.runtime-mode-updated" &&
              event.payload.runtimeMode === "full-access",
          ),
          Stream.runHead,
        );
      yield* setRuntimeMode(orchestrator, "approval-required");
      if (engine === "codex_live") {
        yield* startCodex(attemptId, loose);
        script.picked = Effect.gen(function* () {
          const turn = yield* askCodex("Clean up the branch.");
          yield* turn.end("completed");
          yield* awaitRunEnd(turn);
          yield* loosened;
        }).pipe(Effect.orDie);
        yield* open({ ...start, attemptId: otherAttemptId, runConfig: strict });
        yield* hears(yield* Queue.take(hearing), "And the tags.");
      } else {
        const client = yield* open();
        yield* client.until("ready");
        script.picked = client.call
          .handle({ type: "configure", threadId, runConfig: loose })
          .pipe(Effect.andThen(loosened), Effect.orDie);
        yield* startCodex(otherAttemptId, strict);
      }
      const next = yield* engine === "codex_live" ? Queue.take(turns) : askCodex("And the tags.");
      expect(next.input.runtimePolicy.runtimeMode).toBe("approval-required");
    }).pipe(Effect.scoped),
);

it.effect.each(["codex_live", "streaming"] as const)(
  "keeps a mode that the user sets just before a %s call's own update commits",
  (engine) =>
    Effect.gen(function* () {
      const { emitRealtime, hearing, hears, open, orchestrator, script, ...harness } =
        yield* makeHarness;
      const { realtimeThreads, turns, voice } = harness;
      const loose = { ...start.runConfig, runtimeMode: "full-access" } as const;
      script.setMode = setRuntimeMode(orchestrator, "approval-required").pipe(Effect.orDie);
      if (engine === "streaming") {
        yield* open({ ...start, runConfig: loose });
        yield* hears(yield* Queue.take(hearing), "Clean up the branch.");
      } else {
        yield* voice.start({ threadId, attemptId, offerSdp: "test offer", handoffConfig: loose });
        yield* emitRealtime({
          type: "item",
          threadId: yield* Queue.take(realtimeThreads),
          item: {
            type: "handoff_request",
            handoff_id: "clean-branch",
            input_transcript: "Clean up the branch.",
          },
        });
      }
      expect((yield* Queue.take(turns)).input.runtimePolicy.runtimeMode).toBe("approval-required");
    }).pipe(Effect.scoped),
);

it.effect.each([
  { how: "the user hangs up", fast: false },
  { how: "the user hangs up", fast: true },
  { how: "another client takes over", fast: false },
  { how: "the connection drops", fast: false },
])("sends what was said when $how, ahead of the next call (routing $fast)", ({ fast, how }) =>
  Effect.gen(function* () {
    const { deciding, enableRouting, hearing, hears, open, script, steers, turns } =
      yield* makeHarness;
    if (fast) yield* enableRouting;
    const client = yield* open();
    const sending = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
    script.send = Deferred.succeed(sending, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
    );
    yield* hears(yield* Queue.take(hearing), "Clean up the files.");
    if (fast) yield* Deferred.succeed(yield* Queue.take(deciding), decisionAnswer("none", true));
    yield* Deferred.await(sending);
    const inBackground = Effect.forkScoped({ startImmediately: true });
    if (how === "the user hangs up") yield* client.call.handle({ type: "stop" }).pipe(inBackground);
    if (how === "the connection drops")
      yield* Scope.close(client.scope, Exit.void).pipe(inBackground);
    const opening = yield* open({ ...start, attemptId: otherAttemptId }).pipe(inBackground);
    if (how !== "the connection drops") yield* client.until("closed");
    // Another call can start however long this takes.
    yield* TestClock.adjust("5 seconds");
    const next = yield* Fiber.join(opening);
    yield* hears(yield* Queue.take(hearing), "What time is it?");
    yield* next.until("transcript-final What time is it?");
    if (fast)
      yield* Queue.take(deciding).pipe(
        Effect.flatMap((response) => Deferred.succeed(response, decisionAnswer("none", true))),
        Effect.forkScoped,
      );
    yield* Deferred.succeed(release, undefined);
    const first = yield* Queue.take(turns);
    expect(first.input.message.text).toContain("Clean up the files.");
    yield* first.end("completed");
    const second = yield* Effect.raceFirst(
      Queue.take(steers),
      Effect.map(Queue.take(turns), ({ input }) => input),
    );
    expect(second.message.text).toContain("What time is it?");
  }).pipe(Effect.scoped),
);

it.effect("tells the next call, once, of what the last one could not send", () =>
  Effect.gen(function* () {
    const { deciding, enableRouting, hearing, hears, open, script, turns } = yield* makeHarness;
    yield* enableRouting;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Hide the sidebar.");
    yield* Queue.take(deciding);
    // It fails before the call is over.
    script.send = Effect.die("refused");
    yield* client.call.handle({ type: "stop" });
    const unsent = "audio Sorry, that did not reach the thread. Please say it again.";
    script.send = Effect.void;
    const next = yield* open({ ...start, attemptId: otherAttemptId }, true);
    yield* next.until(unsent);
    yield* next.until("reply-audio-finished 1");
    yield* next.call.handle({ type: "stop" });
    const last = yield* open();
    yield* Queue.take(hearing);
    yield* hears(yield* Queue.take(hearing), "Explain the plan.");
    yield* Deferred.succeed(yield* Queue.take(deciding), decisionAnswer("none", true));
    yield* (yield* Queue.take(turns)).write("a", "Here it is.", { done: true });
    expect(yield* last.until("audio Here it is.")).not.toContain(unsent);
  }).pipe(Effect.scoped),
);

it.effect("sends no okay that was said over a reply when the call ends with it", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, orchestrator, turns } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Explain the plan.");
    const turn = yield* Queue.take(turns);
    yield* turn.write("a", "Here is the plan. ");
    yield* client.until("audio Here is the plan.");
    yield* hears(ear, "Okay.");
    yield* client.until("transcript-final Okay.");
    // Long enough to wait for the end of the reply, and not for longer than an answer to it would.
    yield* TestClock.adjust("500 millis");
    yield* client.call.handle({ type: "stop" });
    const { messages } = yield* orchestrator.getThreadProjection(threadId);
    expect(messages.filter(({ role }) => role === "user")).toHaveLength(1);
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

it.effect.each([
  "reports that it read it",
  "only takes it",
  "answers before it says that it took it",
] as const)("keeps to itself what the user typed into the turn, when the provider %s", (how) =>
  Effect.gen(function* () {
    const { hearing, hears, open, orchestrator, script, steers, turns } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Check the tests.");
    const turn = yield* Queue.take(turns);
    yield* turn.write("first", "One moment. ");
    yield* client.until("audio One moment.");
    const settled = yield* Deferred.make<void>();
    // Until then, only a report tells of it.
    if (how !== "only takes it") script.steer = Deferred.await(settled);
    const reports = how === "reports that it read it";
    const read = Effect.fnUntraced(function* (writtenBefore: Effect.Effect<void> = Effect.void) {
      const { message, providerThread, runId } = yield* Queue.take(steers);
      yield* TestClock.adjust(0);
      yield* writtenBefore;
      if (reports)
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
    yield* read(reports ? turn.write("more", "Two are left.", { done: true }) : Effect.void);
    // It had begun before, so it goes on.
    yield* turn.write("first", "One moment. Still looking.", { done: true });
    yield* client.until("reply-audio-finished 1");
    yield* client.played(1);
    if (reports) {
      // It waited until it was clear that it does not answer the typed message.
      yield* client.until("reply-audio-finished 2");
      yield* client.played(2);
    }
    yield* turn.write("typed", "It is a secret.", { done: true });
    yield* orchestrator.streamStoredEventsFrom({ threadId, eventType: "message.updated" }).pipe(
      Stream.takeUntil(
        ({ event }) => event.type === "message.updated" && event.payload.text === "It is a secret.",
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
    yield* client.until("reply-audio-finished 1");
    yield* client.played(1);
    yield* client.until("reply-audio-finished 2");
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

it.effect("paces a muted call in silence without text-to-speech, and speaks once unmuted", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, turns, voices } = yield* makeHarness;
    const client = yield* open({ ...start, repliesMuted: true });
    const ear = yield* Queue.take(hearing);
    const read = Effect.fnUntraced(function* (reply: number) {
      const frames = yield* client.until(`reply-audio-finished ${reply}`);
      const silence = frames.filter((frame) => /^audio \0+$/u.test(frame));
      const other = frames.filter(
        (frame) => !silence.includes(frame) && /^audio|text/u.test(frame),
      );
      const bytes = silence.reduce((sum, frame) => sum + frame.length - "audio ".length, 0);
      return [...other, `${bytes / 48} ms`];
    });
    const stage: Array<string> = [];
    const long =
      "Here is what each of the parts does, one after another. It takes a while to read.";
    const presenting = yield* client.call
      .present((say) =>
        Effect.forEach(["Done.", long, "Never said."], (text) =>
          Effect.andThen(
            Effect.sync(() => stage.push(text)),
            say(text),
          ),
        ).pipe(Effect.asVoid),
      )
      .pipe(Effect.forkScoped);
    expect(yield* read(1)).toEqual(["reply-text 1 Done.", "2500 ms"]);
    yield* TestClock.adjust("1 minute");
    expect(stage).toEqual(["Done."]);
    yield* client.played(1);
    expect(yield* read(2)).toEqual([`reply-text 2 ${long}`, `${long.length * 35} ms`]);
    yield* hears(ear, "What comes next?");
    yield* client.until("transcript-final What comes next?");
    yield* client.interrupt(2);
    expect(yield* Fiber.join(presenting)).toBe("stopped");
    expect(stage.length).toBe(2);

    const turn = yield* Queue.take(turns);
    yield* turn.write("a", "Lunch.", { done: true });
    yield* turn.write("b", "Then we ship.", { done: true });
    expect(yield* read(3)).toEqual(["reply-text 3 Lunch.", `${6 * 35} ms`]);
    yield* client.call.handle({ type: "mute-replies", muted: false });
    expect(yield* Queue.size(voices)).toBe(0);
    yield* client.played(3);
    yield* client.until("audio Then we ship.");
    expect(yield* Queue.size(voices)).toBe(1);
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

it.effect("takes the last of two settings, also when the first is still being applied", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, script, turns } = yield* makeHarness;
    const client = yield* open();
    const configure = (runtimeMode: "approval-required" | "full-access") =>
      client.call.handle({
        type: "configure",
        threadId,
        runConfig: { ...start.runConfig, runtimeMode },
      });
    script.setMode = Effect.suspend(() => {
      script.setMode = Effect.void;
      return configure("approval-required");
    });
    yield* configure("full-access");
    yield* hears(yield* Queue.take(hearing), "Clean up the files.");
    expect((yield* Queue.take(turns)).input.runtimePolicy.runtimeMode).toBe("approval-required");
  }).pipe(Effect.scoped),
);

/** What the user said on a thread, whether a run took it or not. */
const saidOn = Effect.fnUntraced(function* (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  id: ThreadId,
) {
  const { messages } = yield* orchestrator.getThreadProjection(id);
  return messages.flatMap(({ role, runId, text }) =>
    role === "user" ? [`${runId === null ? "said" : "asked"}: ${text}`] : [],
  );
});

/** What a thread shows as said, from the top down. */
const chatOn = (orchestrator: Orchestrator.OrchestratorV2["Service"], id: ThreadId) =>
  Effect.map(orchestrator.getThreadProjection(id), ({ turnItems }) =>
    turnItems
      .toSorted((left, right) => left.ordinal - right.ordinal)
      .flatMap((item) =>
        item.type === "user_message" || item.type === "assistant_message" ? [item.text] : [],
      ),
  );

const awaitRow = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  id: ThreadId,
  text: string,
) =>
  orchestrator.streamStoredEventsFrom({ threadId: id, eventType: "turn-item.updated" }).pipe(
    Stream.takeUntil(
      ({ event }) =>
        event.type === "turn-item.updated" &&
        event.payload.type === "assistant_message" &&
        event.payload.text === text,
    ),
    Stream.runDrain,
  );

it.effect("moves by voice, where the new thread keeps its own settings until some are picked", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, orchestrator, turns } = yield* makeHarness;
    const loose = {
      ...start.runConfig,
      modelSelection: selection("claude"),
      runtimeMode: "full-access",
      interactionMode: "plan",
    } as const;
    const client = yield* open({ ...start, runConfig: loose }, true);
    const ear = yield* Queue.take(hearing);
    const ask = Effect.fnUntraced(function* (request: string) {
      yield* hears(ear, request);
      return yield* answered;
    });
    const answered = Effect.gen(function* () {
      const turn = yield* Queue.take(turns);
      yield* turn.write("a", "Done.", { done: true });
      yield* turn.end("completed");
      yield* awaitRunEnd(turn);
      const { interactionMode, runtimeMode } = turn.input.runtimePolicy;
      return [turn.input.threadId, turn.input.modelSelection.model, runtimeMode, interactionMode];
    });
    const ownSettings = [otherThreadId, "codex-model", "approval-required", "default"];
    expect(yield* ask("Clean up the branch.")).toEqual([
      threadId,
      "claude-model",
      "full-access",
      "plan",
    ]);

    yield* hears(ear, "Okay, switch to Markets RS.");
    yield* client.until(`switched ${otherThreadId}`);
    expect(yield* ask("Clean up the tags.")).toEqual(ownSettings);
    expect(yield* client.until("audio Done.")).toContain("audio You're now on Markets RS.");
    // Picked on the thread that the client was on before it learned of the move.
    yield* client.call.handle({ type: "configure", threadId, runConfig: loose });
    expect(yield* ask("And the stashes.")).toEqual(ownSettings);

    yield* hears(ear, "Switch back.");
    yield* client.until("audio You're now on Voice call.");
    yield* client.call.handle({ type: "configure", threadId: otherThreadId, runConfig: loose });
    // The work is for the other thread, and it still has its own settings.
    yield* hears(ear, "Switch to Markets RS and check the fees.");
    expect(yield* answered).toEqual(ownSettings);
    yield* client.call.handle({ type: "configure", threadId: otherThreadId, runConfig: loose });
    expect((yield* ask("Clean up the logs.")).slice(0, 3)).toEqual([
      otherThreadId,
      "claude-model",
      "full-access",
    ]);
    expect(Queue.sizeUnsafe(hearing)).toBe(0);
    expect(yield* saidOn(orchestrator, threadId)).toEqual([
      "asked: Clean up the branch.",
      "said: Okay, switch to Markets RS.",
      "said: Switch to Markets RS and check the fees.",
    ]);
    expect(yield* saidOn(orchestrator, otherThreadId)).toEqual([
      "asked: Clean up the tags.",
      "asked: And the stashes.",
      "said: Switch back.",
      "asked: Switch to Markets RS and check the fees.",
      "asked: Clean up the logs.",
    ]);
  }).pipe(Effect.scoped),
);

const modelOn = (orchestrator: Orchestrator.OrchestratorV2["Service"], id: ThreadId) =>
  Effect.map(orchestrator.getThreadProjection(id), ({ thread }) => thread.modelSelection.model);
const isPick = (line: string) => line.startsWith("model-pick");

it.effect.each(["starts on", "moves to", "picks another model on"] as const)(
  "a call that %s a thread at work joins its turn there and does not wait for a model",
  (how) =>
    Effect.gen(function* () {
      const { awaitRunEnd, hearing, hears, open, orchestrator, settings, steers, turns } =
        yield* makeHarness;
      const first = yield* open({ ...start, threadId: otherThreadId });
      yield* hears(yield* Queue.take(hearing), "Run the tests.");
      const working = yield* Queue.take(turns);
      yield* first.call.handle({ type: "stop" });
      yield* first.ended;
      yield* settings.updateSettings({ liveVoiceAgentModelSelection: selection("claude") });

      const startsOn = how === "moves to" ? threadId : otherThreadId;
      const client = yield* open({ ...start, threadId: startsOn }, true);
      const ear = yield* Queue.take(hearing);
      if (how === "moves to") {
        yield* hears(ear, "Switch to Markets RS.");
        yield* client.until("audio You're now on Markets RS.");
        // Its composer shows what the thread runs on, which is no pick.
        yield* client.call.handle({ ...start, type: "configure", threadId: otherThreadId });
      }
      yield* hears(ear, "How is it going?");
      expect((yield* Queue.take(steers)).runId).toBe(working.input.runId);
      const { runs, thread } = yield* orchestrator.getThreadProjection(otherThreadId);
      expect([runs.map(({ status }) => status), thread.modelSelection]).toEqual([
        ["running"],
        selection("codex"),
      ]);
      const byHand = { ...selection("codex"), options: [{ id: "effort", value: "low" }] };
      if (how === "picks another model on")
        yield* client.call.handle({
          type: "configure",
          threadId: otherThreadId,
          runConfig: { ...start.runConfig, modelSelection: byHand },
        });
      yield* working.end("completed");
      yield* awaitRunEnd(working);

      yield* hears(ear, "Then deploy it.");
      const { input } = yield* Queue.take(turns);
      expect([input.threadId, input.modelSelection]).toEqual([
        otherThreadId,
        how === "picks another model on" ? byHand : selection("claude"),
      ]);
    }).pipe(Effect.scoped),
);

it.effect.each([
  "in the composer that the call moves to",
  "in the composer meanwhile",
  "in the thread meanwhile",
] as const)("keeps a model that the user picks %s", (where) =>
  Effect.gen(function* () {
    const { hearing, hears, open, orchestrator, script, settings, turns } = yield* makeHarness;
    yield* settings.updateSettings({ liveVoiceAgentModelSelection: selection("claude") });
    const byHand = { ...selection("codex"), options: [{ id: "effort", value: "low" }] };
    const pick = (id: ThreadId) =>
      where === "in the thread meanwhile"
        ? orchestrator.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("picked-by-hand"),
            threadId: id,
            modelSelection: byHand,
          })
        : client.call.handle({
            type: "configure",
            threadId: id,
            runConfig: { ...start.runConfig, modelSelection: byHand },
          });
    const connected = yield* Deferred.make<void>();
    script.connect = Deferred.await(connected);
    const client = yield* open(undefined, true);
    if (where === "in the composer that the call moves to") {
      yield* Deferred.succeed(connected, undefined);
      const ear = yield* Queue.take(hearing);
      yield* hears(ear, "Switch to Markets RS.");
      yield* client.until("audio You're now on Markets RS.");
      yield* pick(otherThreadId);
      yield* hears(ear, "What are the fees?");
    } else {
      // Picked while the call looks whether the thread can run on its model.
      const looking = yield* Deferred.make<void>();
      const picked = yield* Deferred.make<void>();
      let reads = 0;
      script.readSettings = Effect.suspend(() =>
        (reads += 1) === 2
          ? Effect.andThen(Deferred.succeed(looking, undefined), Deferred.await(picked))
          : Effect.void,
      );
      yield* Deferred.succeed(connected, undefined);
      yield* Deferred.await(looking);
      yield* pick(threadId);
      yield* Deferred.succeed(picked, undefined);
      yield* hears(yield* Queue.take(hearing), "What are the fees?");
    }
    expect((yield* Queue.take(turns)).input.modelSelection).toEqual(byHand);
  }).pipe(Effect.scoped),
);

it.effect("takes no model for picked during the call that was picked elsewhere before it", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, orchestrator, settings, turns } = yield* makeHarness;
    yield* open();
    yield* hears(yield* Queue.take(hearing), "Run the tests.");
    yield* Queue.take(turns);
    yield* orchestrator.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make("picked-before-the-call"),
      threadId: otherThreadId,
      modelSelection: { ...selection("codex"), options: [{ id: "effort", value: "low" }] },
    });
    yield* settings.updateSettings({ liveVoiceAgentModelSelection: selection("claude") });
    yield* open(undefined, true);
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Switch to Markets RS.");
    yield* hears(ear, "What are the fees?");
    const { input } = yield* Queue.take(turns);
    expect([input.threadId, input.modelSelection]).toEqual([otherThreadId, selection("claude")]);
  }).pipe(Effect.scoped),
);

it.effect("gives each thread the coding agent for calls once, until the user picks another", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, orchestrator, settings, turns } = yield* makeHarness;
    yield* settings.updateSettings({ liveVoiceAgentModelSelection: selection("claude") });
    const client = yield* open(undefined, true);
    const ear = yield* Queue.take(hearing);
    const ask = Effect.fnUntraced(function* (words: string) {
      yield* hears(ear, words);
      const turn = yield* Queue.take(turns);
      yield* turn.end("completed");
      yield* awaitRunEnd(turn);
      return [turn.input.threadId, turn.input.modelSelection.model];
    });
    yield* client.until(`model-pick ${threadId} claude-model`);
    yield* hears(ear, "Switch to Markets RS.");
    expect((yield* client.until("audio You're now on Markets RS.")).filter(isPick)).toEqual([]);
    expect(yield* modelOn(orchestrator, otherThreadId)).toBe("codex-model");
    expect(yield* ask("What are the fees?")).toEqual([otherThreadId, "claude-model"]);

    // Picked in the composer, which then shows it wherever the call goes.
    const byHand = (id: ThreadId, provider: string) =>
      client.call.handle({
        type: "configure",
        threadId: id,
        runConfig: { ...start.runConfig, modelSelection: selection(provider) },
      });
    yield* byHand(otherThreadId, "claude");
    yield* byHand(otherThreadId, "codex");
    expect(yield* ask("And the rebates?")).toEqual([otherThreadId, "codex-model"]);
    yield* hears(ear, "Switch back.");
    expect(yield* ask("Is it out?")).toEqual([threadId, "claude-model"]);
    yield* hears(ear, "Switch to Markets RS.");
    expect(yield* ask("And the limits?")).toEqual([otherThreadId, "codex-model"]);

    // The call comes back, still on that thread, and the pick there goes on to count.
    yield* Scope.close(client.scope, Exit.void);
    const { runConfig: _, ...rejoin } = start;
    const back = yield* open({ ...rejoin, rejoinOf: client.call.callId });
    yield* hears(yield* Queue.take(hearing), "And the volumes?");
    const { input } = yield* Queue.take(turns);
    expect([input.threadId, input.modelSelection.model]).toEqual([otherThreadId, "codex-model"]);
    expect((yield* back.until("transcript-final And the volumes?")).filter(isPick)).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect.each([
  { why: "Fast viewport routing is off", meaning: undefined },
  { why: "the thread is unclear", meaning: { thread: "Markets RS", confidence: 0.69 } },
  { why: "the thread is not one of the choices", meaning: { thread: "t99" } },
] as const)("leaves a switch to the agent, once, while $why", ({ meaning }) =>
  Effect.gen(function* () {
    const { deciding, enableRouting, hearing, hears, open, orchestrator, settings, turns } =
      yield* makeHarness;
    yield* enableRouting;
    if (meaning === undefined) yield* settings.updateSettings({ liveVoiceDecisionsEnabled: false });
    const client = yield* open();
    yield* hears(yield* Queue.take(hearing), "Switch to Markets RS.");
    if (meaning !== undefined) yield* Deferred.succeed(yield* Queue.take(deciding), meaning);
    const { input } = yield* Queue.take(turns);
    expect(input.message.text).toContain("Switch to Markets RS.");
    expect(input.modelSelection).toEqual(selection("codex"));
    expect(client.call.threadId).toBe(threadId);
    expect(yield* saidOn(orchestrator, threadId)).toEqual(["asked: Switch to Markets RS."]);
    expect(Queue.sizeUnsafe(deciding)).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("names the thread it left when its model hits a rate limit", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, turns } = yield* makeHarness;
    const client = yield* open(undefined, true);
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Run the tests.");
    const left = yield* Queue.take(turns);
    yield* hears(ear, "Switch to Markets RS.");
    yield* client.until(`switched ${otherThreadId}`);
    yield* left.end("failed", {
      class: "provider_error",
      message: "Request failed with status code 429.",
      code: null,
      retryable: false,
    });
    const notice =
      "The model on the other thread “Voice call” hit its rate limit. Switch back to choose another model there.";
    const frames = yield* client.until(`audio ${notice}`);
    expect(frames).toContain(`error ${notice}`);
    expect(client.call.threadId).toBe(otherThreadId);
  }).pipe(Effect.scoped),
);

it.effect.each([
  { heard: "before the call moves", isEarly: true },
  { heard: "only once it has moved", isEarly: false },
])("names the thread it left with its answer, if the user was heard $heard", ({ isEarly }) =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, held, open, turns } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Run the tests.");
    const left = yield* Queue.take(turns);
    yield* left.write("a", "I run them now. This ta");
    yield* client.until("audio I run them now.");

    if (isEarly) {
      yield* hears(ear, "Switch to", "partial");
      yield* client.until("transcript-partial Switch to");
      yield* client.interrupt(1);
      yield* client.until("reply-interrupted 1");
    }
    yield* hears(ear, "Switch to Markets RS.");
    expect(yield* client.until(`switched ${otherThreadId}`)).toEqual([
      "transcript-final Switch to Markets RS.",
      ...(isEarly ? [] : ["reply-interrupted 1"]),
      `switched ${otherThreadId}`,
    ]);
    yield* client.until("reply-started 2");
    // On its way since before the client learned that the reply was over.
    if (!isEarly) yield* client.interrupt(1);
    yield* client.until("reply-audio-finished 2");
    yield* client.played(2);
    yield* left.write("a", "I run them now. This takes a minute.", { done: true });

    yield* hears(ear, "What changed here?");
    const here = yield* Queue.take(turns);
    expect(here.input.threadId).toBe(otherThreadId);
    yield* here.write("a", "Two fees changed. ");
    yield* left.write("b", "All **tests** pass.", { done: true });
    yield* here.write("a", "Two fees changed. Both went down.", { done: true });
    yield* here.end("completed");
    const spoken = (line: string) => /^audio|interrupted/.test(line);
    expect((yield* client.until("audio Both went down.")).filter(spoken)).toEqual([
      ...(isEarly ? [] : ["reply-interrupted 1"]),
      "audio Two fees changed.",
      "audio Both went down.",
    ]);
    yield* left.emit(yield* approvalOf(left));
    yield* client.until(
      "audio The other thread “Voice call” needs your approval before it can go on.",
    );
    yield* left.end("completed");
    yield* awaitRunEnd(left);
    const named = "From the other thread “Voice call”: All tests pass.";
    expect((yield* client.until(`audio ${named}`)).filter(spoken)).toEqual([`audio ${named}`]);
    // The row is on the other thread, where the client does not look for it.
    expect(client.rows.at(-1)).toEqual([named, undefined]);
    yield* client.until("reply-audio-finished 5");
    yield* Effect.forEach([3, 4, 5], client.played, { discard: true });
    // Nothing is left to follow there.
    yield* TestClock.adjust(0);
    expect(held).toEqual({ subscriptions: 1, sessions: 1 });
  }).pipe(Effect.scoped),
);

it.effect.each(["says so", "says nothing"] as const)(
  "follows the agent that moves the call and %s, and lets it speak",
  (how) =>
    Effect.gen(function* () {
      const { awaitRunEnd, hearing, hears, open, stage, turns, voice } = yield* makeHarness;
      const client = yield* open();
      const ear = yield* Queue.take(hearing);
      yield* hears(ear, "Take me to the thread about fees.");
      const { end, input, write } = yield* Queue.take(turns);
      const caller = { threadId, runId: input.runId };
      const second = {
        say: "Second.",
        stage: { show: { kind: "diff", path: "src/a.ts" } },
      } as const;
      yield* voice.present({ ...caller, steps: [{ say: "First." }, second] });
      yield* client.until("reply-audio-finished 1");
      expect(yield* voice.switchThread({ ...caller, toThreadId: otherThreadId })).toEqual({
        status: "switched",
        thread: { threadId: otherThreadId, title: "Markets RS", project: "Voice project" },
      });
      expect(yield* client.until(`switched ${otherThreadId}`)).toEqual([
        "reply-interrupted 1",
        `switched ${otherThreadId}`,
      ]);
      expect(yield* voice.switchThread({ ...caller, toThreadId: otherThreadId })).toMatchObject({
        status: "already-there",
      });
      expect(yield* voice.refreshContext(caller)).toMatchObject({
        thread: { threadId: otherThreadId },
      });
      const words = how === "says so" ? "Here we are, on the fees." : "You're now on Markets RS.";
      if (how === "says so") yield* write("a", words, { done: true });
      yield* end("completed");
      yield* awaitRunEnd({ input });
      expect(yield* client.until("reply-audio-finished 2")).toContain(`audio ${words}`);
      yield* client.played(2);
      expect((yield* stage.get(threadId)).panes).toHaveLength(0);

      yield* hears(ear, "What is open here?");
      const next = yield* Queue.take(turns);
      expect(next.input.threadId).toBe(otherThreadId);
      yield* next.write("a", "Nothing.", { done: true });
      expect(
        (yield* client.until("audio Nothing.")).filter((line) => line.startsWith("audio ")),
      ).toEqual(["audio Nothing."]);
    }).pipe(Effect.scoped),
);

it.effect("takes what is said in order, each on the thread the call is on by then", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, orchestrator, script, steers, turns, voice } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Find the thread about fees.");
    const { input, write } = yield* Queue.take(turns);
    yield* write("a", "One moment. ");
    yield* client.until("audio One moment.");
    const sending = yield* Deferred.make<void>();
    const sent = yield* Deferred.make<void>();
    yield* Effect.addFinalizer(() => Deferred.succeed(sent, undefined));
    script.send = Deferred.succeed(sending, undefined).pipe(Effect.andThen(Deferred.await(sent)));
    yield* hears(ear, "Clean up the files.");
    yield* Deferred.await(sending);
    // The move ends the reply that this is said over, which does not make it an answer.
    yield* hears(ear, "Okay.");
    yield* hears(ear, "What changed here?");
    // Not written before the call has left, and too late for that thread then.
    const runConfig = { ...start.runConfig, runtimeMode: "full-access" } as const;
    yield* client.call.handle({ type: "configure", threadId, runConfig });
    yield* TestClock.adjust("500 millis");
    yield* voice.switchThread({ threadId, runId: input.runId, toThreadId: otherThreadId });
    script.send = Effect.void;
    const next = yield* open({ ...start, attemptId: otherAttemptId });
    yield* hears(yield* Queue.take(hearing), "Then the docs.");
    yield* next.until("transcript-final Then the docs.");
    yield* TestClock.adjust(0);
    yield* Deferred.succeed(sent, undefined);

    expect((yield* Queue.take(steers)).message.text).toContain("Clean up the files.");
    expect((yield* Queue.take(steers)).message.text).toContain("Then the docs.");
    const here = yield* Queue.take(turns);
    expect(here.input.message.text).toContain("What changed here?");
    expect([here.input.threadId, here.input.runtimePolicy.runtimeMode]).toEqual([
      otherThreadId,
      "approval-required",
    ]);
    yield* TestClock.adjust(0);
    const { thread } = yield* orchestrator.getThreadProjection(threadId);
    expect(thread.runtimeMode).toBe("approval-required");
    expect(yield* saidOn(orchestrator, threadId)).toHaveLength(3);
    expect(yield* saidOn(orchestrator, otherThreadId)).toEqual(["asked: What changed here?"]);
  }).pipe(Effect.scoped),
);

it.effect("sends what follows a switch where that leads, however soon it is said", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, orchestrator, script, turns } = yield* makeHarness;
    yield* open();
    const ear = yield* Queue.take(hearing);
    const preparing = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
    script.picked = Deferred.succeed(preparing, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
    );
    yield* hears(ear, "Switch to Markets RS.");
    yield* Deferred.await(preparing);
    yield* hears(ear, "What are the fees?");
    yield* hears(ear, "Switch back.");
    yield* hears(ear, "Run the tests.");
    yield* TestClock.adjust(0);
    yield* Deferred.succeed(release, undefined);
    // Each thread starts its own run, in no particular order.
    yield* Queue.take(turns);
    yield* Queue.take(turns);
    expect(yield* saidOn(orchestrator, otherThreadId)).toEqual([
      "asked: What are the fees?",
      "said: Switch back.",
    ]);
    expect(yield* saidOn(orchestrator, threadId)).toEqual([
      "said: Switch to Markets RS.",
      "asked: Run the tests.",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("sends all that was finished before a hang-up, also what nobody had looked at yet", () =>
  Effect.gen(function* () {
    const { enableRouting, hearing, hears, open, orchestrator } = yield* makeHarness;
    yield* enableRouting;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Clean up the files.");
    // Said in silence, so it answers something.
    yield* hears(ear, "Okay.");
    yield* client.until("transcript-final Okay.");
    yield* client.call.handle({ type: "stop" });
    expect(yield* saidOn(orchestrator, threadId)).toEqual([
      "asked: Clean up the files.",
      "asked: Okay.",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("waits for another device's last requests when it comes back to a thread", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, script, steers, turns } = yield* makeHarness;
    const first = yield* open(undefined, true);
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Run the tests.");
    yield* Queue.take(turns);
    yield* hears(ear, "Switch to Markets RS.");
    yield* first.until("reply-audio-finished 1");

    const second = yield* open({ ...start, attemptId: otherAttemptId });
    const secondEar = yield* Queue.take(hearing);
    const sending = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
    script.send = Deferred.succeed(sending, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
    );
    yield* hears(secondEar, "Then check the totals.");
    yield* Deferred.await(sending);
    yield* hears(secondEar, "And the taxes.");
    yield* second.until("transcript-final And the taxes.");
    const stop = yield* second.call.handle({ type: "stop" }).pipe(Effect.forkScoped);
    yield* second.until("closed");
    yield* TestClock.adjust("5 seconds");
    yield* Fiber.join(stop);

    script.send = Effect.void;
    yield* hears(ear, "Switch back.");
    yield* hears(ear, "Finally check the fees.");
    yield* first.until(`switched ${threadId}`);
    yield* TestClock.adjust(0);
    yield* Deferred.succeed(release, undefined);
    for (const text of ["Then check the totals.", "And the taxes.", "Finally check the fees."])
      expect((yield* Queue.take(steers)).message.text).toContain(text);
  }).pipe(Effect.scoped),
);

it.effect("leaves a thread only once the settings picked there are written", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, orchestrator, script, turns } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    const writing = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
    script.setMode = Deferred.succeed(writing, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
    );
    const runConfig = { ...start.runConfig, runtimeMode: "full-access" } as const;
    yield* client.call.handle({ type: "configure", threadId, runConfig });
    yield* Deferred.await(writing);
    yield* hears(ear, "Switch to Markets RS.");
    yield* client.until("transcript-final Switch to Markets RS.");
    yield* TestClock.adjust(0);
    expect(client.call.threadId).toBe(threadId);
    yield* Deferred.succeed(release, undefined);
    yield* client.until(`switched ${otherThreadId}`);
    const { thread } = yield* orchestrator.getThreadProjection(threadId);
    expect(thread.runtimeMode).toBe("full-access");
    yield* hears(ear, "What changed here?");
    expect((yield* Queue.take(turns)).input.runtimePolicy.runtimeMode).toBe("approval-required");
  }).pipe(Effect.scoped),
);

it.effect("applies what is picked on each thread, also once the call is back on the first", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, orchestrator } = yield* makeHarness;
    const client = yield* open(undefined, true);
    const ear = yield* Queue.take(hearing);
    const pick = Effect.fnUntraced(function* (
      id: ThreadId,
      runtimeMode: "approval-required" | "full-access",
    ) {
      const runConfig = { ...start.runConfig, runtimeMode };
      yield* client.call.handle({ type: "configure", threadId: id, runConfig });
      yield* TestClock.adjust(0);
      return (yield* orchestrator.getThreadProjection(id)).thread.runtimeMode;
    });
    expect(yield* pick(threadId, "full-access")).toBe("full-access");
    yield* hears(ear, "Switch to Markets RS.");
    yield* client.until("reply-audio-finished 1");
    expect(yield* pick(otherThreadId, "full-access")).toBe("full-access");
    yield* hears(ear, "Switch back.");
    yield* client.until("reply-audio-finished 2");
    expect(yield* pick(threadId, "approval-required")).toBe("approval-required");
  }).pipe(Effect.scoped),
);

it.effect("changes no Stage that the call has left while the fast model decided", () =>
  Effect.gen(function* () {
    const { deciding, enableRouting, hearing, hears, open, stage, turns, voice } =
      yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Find the thread about fees.");
    const { input } = yield* Queue.take(turns);
    yield* enableRouting;
    yield* hears(ear, "Hide the sidebar.");
    const decision = yield* Queue.take(deciding);
    yield* voice.switchThread({ threadId, runId: input.runId, toThreadId: otherThreadId });
    yield* Deferred.succeed(decision, decisionAnswer("sidebar_hide", false));
    expect((yield* Queue.take(turns)).input.threadId).toBe(otherThreadId);
    expect((yield* stage.get(threadId)).revision).toBe(0);
    expect(client.call.threadId).toBe(otherThreadId);
  }).pipe(Effect.scoped),
);

it.effect("goes on talking when another agent moves the call in the middle of a sentence", () =>
  Effect.gen(function* () {
    const { createThread, hearing, hears, open, turns, voice } = yield* makeHarness;
    const thirdThreadId = ThreadId.make("thread-further-on");
    yield* createThread(thirdThreadId, "Docs");
    const client = yield* open(undefined, true);
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Find the thread about fees.");
    const first = yield* Queue.take(turns);
    const caller = { threadId, runId: first.input.runId };
    yield* voice.switchThread({ ...caller, toThreadId: otherThreadId });
    yield* hears(ear, "Find the docs.");
    const second = yield* Queue.take(turns);
    yield* first.write("a", "Here we are. This ta");
    yield* client.until("audio Here we are.");
    yield* voice.switchThread({
      threadId: otherThreadId,
      runId: second.input.runId,
      toThreadId: thirdThreadId,
    });
    expect(yield* client.until(`switched ${thirdThreadId}`)).toContain("reply-interrupted 1");
    yield* second.write("a", "These are the docs.", { done: true });
    yield* client.until("audio These are the docs.");
  }).pipe(Effect.scoped),
);

it.effect("repeats no answer that was heard to its end, however short it was", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, turns } = yield* makeHarness;
    const client = yield* open(undefined, true);
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Run the tests.");
    const left = yield* Queue.take(turns);
    yield* left.write("a", "All tests pass.", { done: true });
    yield* left.end("completed");
    yield* awaitRunEnd(left);
    yield* client.until("reply-audio-finished 1");
    yield* hears(ear, "Switch to Markets RS.");
    yield* hears(ear, "What changed?");
    yield* (yield* Queue.take(turns)).write("a", "Two fees.", { done: true });
    const frames = yield* client.until("audio Two fees.");
    expect(frames.filter((line) => line.startsWith("audio "))).toEqual([
      "audio You're now on Markets RS.",
      "audio Two fees.",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("says an answer that moves cut off until somebody has heard it", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, turns, voice } = yield* makeHarness;
    const client = yield* open();
    const { callId } = client.call;
    const move = (toThreadId: ThreadId) =>
      voice
        .switchThread({ threadId, callId, toThreadId })
        .pipe(Effect.andThen(client.until(`switched ${toThreadId}`)));
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Run the tests.");
    const left = yield* Queue.take(turns);
    yield* move(otherThreadId);
    yield* left.write("a", "All tests pass.", { done: true });
    yield* left.end("completed");
    yield* awaitRunEnd(left);
    const answer = "audio From the other thread “Voice call”: All tests pass.";
    yield* client.until(answer);
    yield* move(threadId);
    yield* TestClock.adjust("5 seconds");
    yield* move(otherThreadId);
    yield* client.until(answer);
    yield* client.until("reply-audio-finished 2");
    yield* client.played(2);
    yield* move(threadId);
    yield* move(otherThreadId);
    yield* hears(ear, "What changed?");
    yield* (yield* Queue.take(turns)).write("a", "Two fees.", { done: true });
    expect(yield* client.until("audio Two fees.")).not.toContain(answer);
  }).pipe(Effect.scoped),
);

it.effect("stays when the thread is archived by the time the move is prepared", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, orchestrator, script, turns } = yield* makeHarness;
    const client = yield* open(undefined, true);
    script.picked = Effect.orDie(
      orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive"),
        threadId: otherThreadId,
      }),
    );
    yield* hears(yield* Queue.take(hearing), "Switch to Markets RS.");
    yield* client.until("audio That thread has been archived or deleted.");
    expect(client.call.threadId).toBe(threadId);
    expect(Queue.sizeUnsafe(turns)).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("tells a client that comes back what a thread has been waiting for since", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, orchestrator, turns } = yield* makeHarness;
    const client = yield* open(undefined, true);
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Run the tests.");
    const left = yield* Queue.take(turns);
    yield* hears(ear, "Switch to Markets RS.");
    yield* client.until("reply-audio-finished 1");
    yield* Scope.close(client.scope, Exit.void);
    yield* left.emit(yield* approvalOf(left));
    yield* orchestrator
      .streamStoredEventsFrom({ threadId, eventType: "runtime-request.updated" })
      .pipe(Stream.runHead);
    const again = yield* open({ ...start, rejoinOf: client.call.callId }, true);
    const notice = "audio The other thread “Voice call” needs your approval before it can go on.";
    yield* again.until(notice);
    // The provider can report it again.
    yield* left.emit(yield* approvalOf(left));
    yield* hears(yield* Queue.take(hearing), "What changed?");
    yield* (yield* Queue.take(turns)).write("a", "Two fees.", { done: true });
    expect(yield* again.until("audio Two fees.")).not.toContain(notice);
  }).pipe(Effect.scoped),
);

it.effect("says nothing of an approval that was answered while it was looked up", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, orchestrator, script, turns } = yield* makeHarness;
    const client = yield* open();
    yield* hears(yield* Queue.take(hearing), "Run the tests.");
    const turn = yield* Queue.take(turns);
    yield* Scope.close(client.scope, Exit.void);
    yield* turn.emit(yield* approvalOf(turn));
    const requests = orchestrator.streamStoredEventsFrom({
      threadId,
      eventType: "runtime-request.updated",
    });
    yield* Stream.runHead(requests);
    const answered = yield* Deferred.make<void>();
    // Another device answers right after this one has read that it is open.
    script.readOpen = Effect.suspend(() => {
      script.readOpen = Effect.void;
      return orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer-elsewhere"),
        threadId,
        requestId: RuntimeRequestId.make("request-1"),
        decision: "cancel",
      });
    }).pipe(
      Effect.andThen(Stream.runDrain(Stream.take(requests, 2))),
      Effect.andThen(Deferred.succeed(answered, undefined)),
      Effect.orDie,
    );
    const again = yield* open({ ...start, rejoinOf: client.call.callId }, true);
    yield* Deferred.await(answered);
    yield* turn.write("a", "All tests pass.", { done: true });
    expect((yield* again.until("audio All tests pass.")).join("\n")).not.toContain("approval");
  }).pipe(Effect.scoped),
);

it.effect(
  "takes back a client that lost its connection again before it heard of the new call",
  () =>
    Effect.gen(function* () {
      const { hearing, hears, open, turns } = yield* makeHarness;
      const client = yield* open();
      yield* hears(yield* Queue.take(hearing), "Run the tests.");
      const turn = yield* Queue.take(turns);
      // The server has not noticed yet that either connection is gone.
      const back = { ...start, rejoinOf: client.call.callId };
      const unheard = yield* open(back);
      yield* client.until("closed");
      const again = yield* open(back);
      yield* unheard.until("closed");
      yield* turn.write("a", "All tests pass.", { done: true });
      yield* again.until("audio All tests pass.");
    }).pipe(Effect.scoped),
);

it.effect.each(["during", "after"] as const)(
  "rejoins on the latest thread when the network drops %s a move",
  (when) =>
    Effect.gen(function* () {
      const { awaitRunEnd, hearing, hears, open, orchestrator, script, service, turns } =
        yield* makeHarness;
      const client = yield* open();
      const ear = yield* Queue.take(hearing);
      yield* hears(ear, "Run the tests.");
      const left = yield* Queue.take(turns);
      const dropped = yield* Deferred.make<void>();
      const drop = Scope.close(client.scope, Exit.void).pipe(
        Effect.andThen(Deferred.succeed(dropped, undefined)),
      );
      if (when === "during") script.picked = Effect.forkDetach(drop, { startImmediately: true });
      yield* hears(ear, "Switch to Markets RS.");
      if (when === "after") {
        yield* client.until(`switched ${otherThreadId}`);
        yield* drop;
      }
      yield* Deferred.await(dropped);
      for (const id of [threadId, otherThreadId])
        expect(Option.isNone(yield* service.find(id))).toBe(true);
      yield* left.write("a", "All tests pass.", { done: true });
      yield* left.end("completed");
      yield* awaitRunEnd(left);

      const again = yield* open({ ...start, rejoinOf: client.call.callId }, true);
      const nextEar = yield* Queue.take(hearing);
      const answer = "All tests pass.";
      if (when === "during") {
        // It is still where the user last heard it to be, and what it missed is worth asking again.
        expect(
          yield* again.until("audio Sorry, that did not reach the thread. Please say it again."),
        ).toContain(`audio ${answer}`);
        yield* hears(nextEar, "Switch to Markets RS.");
      }
      expect(yield* again.until("audio You're now on Markets RS.")).toContain(
        `switched ${otherThreadId}`,
      );
      if (when === "after")
        yield* again.until(`audio From the other thread “Voice call”: ${answer}`);

      yield* hears(nextEar, "Switch back.");
      yield* again.until("audio You're now on Voice call.");
      yield* again.until(`reply-audio-finished ${when === "during" ? 4 : 3}`);
      yield* again.call.handle({ type: "stop" });
      const last = yield* open();
      yield* hears(yield* Queue.take(hearing), "What is next?");
      yield* (yield* Queue.take(turns)).write("a", "Lunch.", { done: true });
      expect((yield* last.until("audio Lunch.")).join("\n")).not.toContain(answer);
      expect(yield* saidOn(orchestrator, threadId)).toEqual([
        "asked: Run the tests.",
        ...Array.from({ length: when === "during" ? 2 : 1 }, () => "said: Switch to Markets RS."),
        "asked: What is next?",
      ]);
    }).pipe(Effect.scoped),
);

it.effect("stays when a thread has a call, also when two calls want to swap", () =>
  Effect.gen(function* () {
    const { hearing, hears, held, open, orchestrator, script, service, turns, voice } =
      yield* makeHarness;
    const first = yield* open();
    const ear = yield* Queue.take(hearing);
    const second = yield* open({ ...start, attemptId: otherAttemptId, threadId: otherThreadId });
    const otherEar = yield* Queue.take(hearing);
    yield* hears(ear, "Switch to Markets RS.");
    yield* hears(otherEar, "Switch to the voice call thread.");
    yield* hears(otherEar, "What changed?");
    const refusal = "audio That thread has a call of its own. End that one first.";
    yield* first.until(refusal);
    yield* second.until(refusal);
    expect((yield* Queue.take(turns)).input.threadId).toBe(otherThreadId);
    yield* second.call.handle({ type: "stop" });
    const codex = { attemptId: otherAttemptId, threadId: otherThreadId };
    yield* voice.start({ ...codex, offerSdp: "test offer" });
    yield* hears(ear, "Switch to Markets RS.");
    yield* first.interrupt(1);
    yield* first.until(refusal);
    expect(first.call.threadId).toBe(threadId);
    yield* voice.stop(codex);

    // Hanging up waits for the move, and then ends the call where it is.
    const stopped = yield* Deferred.make<void>();
    const stop = first.call
      .handle({ type: "stop" })
      .pipe(Effect.andThen(Deferred.succeed(stopped, undefined)));
    script.picked = Effect.forkDetach(stop, { startImmediately: true });
    yield* hears(ear, "Switch to Markets RS.");
    yield* Deferred.await(stopped);
    yield* first.until("closed");
    for (const id of [threadId, otherThreadId])
      expect(Option.isNone(yield* service.find(id))).toBe(true);
    expect(held).toEqual({ subscriptions: 0, sessions: 0 });
    expect(yield* saidOn(orchestrator, threadId)).toEqual(
      Array.from({ length: 3 }, () => "said: Switch to Markets RS."),
    );
  }).pipe(Effect.scoped),
);

it.effect("lets two calls ask for each other's thread at once", () =>
  Effect.gen(function* () {
    const locks = yield* KeyedLock.make<ThreadId>();
    const [first, second] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    const wait = (id: ThreadId, until: Deferred.Deferred<void>) =>
      locks.withLock(id, Deferred.await(until)).pipe(Effect.forkChild({ startImmediately: true }));
    // Each waits for its first thread when that is freed, and gets it before the other one's.
    yield* wait(threadId, first);
    yield* wait(otherThreadId, second);
    const moves = yield* Effect.forEach(
      [
        [threadId, otherThreadId],
        [otherThreadId, threadId],
      ] as const,
      (threads) =>
        withBothThreads(locks, threads, Effect.succeed("done")).pipe(
          Effect.forkChild({ startImmediately: true }),
        ),
    );
    yield* Deferred.succeed(first, undefined);
    yield* TestClock.adjust(0);
    yield* Deferred.succeed(second, undefined);
    expect(yield* Effect.forEach(moves, Fiber.join)).toEqual(["done", "done"]);
  }).pipe(Effect.scoped),
);

const layerRequestAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "streaming-voice-route-" })),
  Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const serveVoiceRoute = Effect.fnUntraced(function* (voice: LiveVoice.LiveVoiceService["Service"]) {
  const context = yield* Layer.build(
    HttpRouter.serve(streamingVoiceRouteLayer, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(
      Layer.provide(Layer.succeed(LiveVoice.LiveVoiceService, voice)),
      Layer.provideMerge(layerRequestAuth),
      Layer.provideMerge(NodeHttpServer.layerTest),
    ),
  );
  const auth = Context.get(context, EnvironmentAuth.EnvironmentAuth);
  const { address } = Context.get(context, HttpServer.HttpServer);
  if (address._tag === "UnixPathAddress") return yield* Effect.die("Expected a TCP test server");
  const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
  const url = new URL(STREAMING_VOICE_PATH, `ws://${host}:${address.port}`);
  const issueAccess = Effect.fnUntraced(function* (
    scope = AuthOrchestrationOperateScope as
      | typeof AuthOrchestrationOperateScope
      | typeof AuthOrchestrationReadScope,
    use: "rpc" | "media" = "media",
  ) {
    const session = yield* auth.issueSession({ scopes: [scope] });
    const { ticket } = yield* auth.issueWebSocketTicket(session, { use });
    const endpoint = new URL(url);
    endpoint.searchParams.set("wsTicket", Redacted.value(ticket));
    return { endpoint, sessionId: session.sessionId };
  });
  const issueTicket = (
    scope?: typeof AuthOrchestrationOperateScope | typeof AuthOrchestrationReadScope,
    use?: "rpc" | "media",
  ) => issueAccess(scope, use).pipe(Effect.map(({ endpoint }) => endpoint));
  return { url, issueTicket, issueAccess, revokeSession: auth.revokeSession };
});

const decodeVoiceEvent = Schema.decodeUnknownOption(Schema.fromJsonString(StreamingVoiceEvent));
const openSocket = Effect.fnUntraced(function* (url: URL) {
  type Frame = StreamingVoiceEvent | string | { readonly type: "disconnected" };
  const frames = yield* Queue.unbounded<Frame>();
  const socket = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeWS.WebSocket(url)),
    (socket) => Effect.sync(() => socket.terminate()),
  );
  socket.binaryType = "arraybuffer";
  socket.on("message", (data, binary) => {
    const frame = binary
      ? new TextDecoder().decode(data as ArrayBuffer)
      : Option.getOrThrow(decodeVoiceEvent(data.toString()));
    Queue.offerUnsafe(frames, frame);
  });
  const closed = yield* Deferred.make<void>();
  socket.on("close", () => {
    Queue.offerUnsafe(frames, { type: "disconnected" });
    Deferred.doneUnsafe(closed, Effect.void);
  });
  yield* Effect.callback<void, Error>((resume) => {
    socket.once("open", () => resume(Effect.void));
    socket.on("error", (error) => resume(Effect.fail(error)));
  });
  const send = (command: StreamingVoiceCommand | Uint8Array | string) =>
    Effect.sync(() =>
      socket.send(
        command instanceof Uint8Array || typeof command === "string"
          ? command
          : JSON.stringify(command),
      ),
    );
  return {
    send,
    next: Queue.take(frames),
    close: Effect.sync(() => socket.terminate()).pipe(Effect.andThen(Deferred.await(closed))),
  };
});

const refusedStatus = Effect.fnUntraced(function* (url: URL) {
  const socket = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeWS.WebSocket(url)),
    (socket) => Effect.sync(() => socket.terminate()),
  );
  return yield* Effect.callback<number, Error>((resume) => {
    socket.on("error", (error) => resume(Effect.fail(error)));
    socket.once("open", () => resume(Effect.succeed(101)));
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      resume(Effect.succeed(response.statusCode ?? 0));
    });
  });
});

it.live("streams a complete turn on an authenticated socket and rejoins after a drop", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, orchestrator, turns, voice } = yield* makeHarness;
    const { issueTicket } = yield* serveVoiceRoute(voice);
    const client = yield* openSocket(yield* issueTicket());
    yield* client.send(start);
    const ready = yield* client.next;
    expect(ready).toMatchObject({ type: "ready" });
    if (typeof ready === "string" || ready.type !== "ready")
      return yield* Effect.die("Expected ready");
    const ear = yield* Queue.take(hearing);
    yield* client.send(new Uint8Array([0, 0, 1, 0]));
    expect(yield* Queue.take(ear.audio)).toEqual(new Uint8Array([0, 0, 1, 0]));
    yield* client.send({ type: "ping" });
    expect(yield* client.next).toEqual({ type: "pong" });
    yield* hears(ear, "What changed?");
    const turn = yield* Queue.take(turns);
    expect(turn.input.modelSelection.model).toBe("codex-model");
    expect(turn.input.message.text).toContain("hears each sentence as you write it");
    expect(yield* client.next).toMatchObject({ type: "transcript-final", text: "What changed?" });

    yield* turn.write("answer", "Two files changed. The fir");
    const replyId = `${ready.callId}:reply:1`;
    expect(yield* client.next).toEqual({ type: "reply-started", replyId });
    expect(yield* client.next).toMatchObject({
      type: "reply-text",
      replyId,
      delta: "Two files changed. ",
    });
    expect(yield* client.next).toBe("Two files changed.");
    expect(
      (yield* orchestrator.getThreadProjection(threadId)).messages.some(
        ({ role }) => role === "assistant",
      ),
    ).toBe(false);

    yield* turn.write("answer", "Two files changed. The first is a.ts.", { done: true });
    yield* turn.end("completed");
    expect(yield* client.next).toMatchObject({
      type: "reply-text",
      replyId,
      delta: "The first is a.ts. ",
    });
    expect(yield* client.next).toBe("The first is a.ts.");
    expect(yield* client.next).toEqual({ type: "reply-audio-finished", replyId });
    yield* client.send({ type: "playback-finished", replyId });
    yield* awaitRunEnd(turn);

    yield* client.close;
    expect(yield* client.next).toEqual({ type: "disconnected" });
    yield* Deferred.await(ear.closed);
    const rejoined = yield* openSocket(yield* issueTicket());
    yield* rejoined.send({ ...start, attemptId: otherAttemptId, rejoinOf: ready.callId });
    expect(yield* rejoined.next).toMatchObject({ type: "ready" });
    yield* rejoined.send({ type: "stop" });
    expect(yield* rejoined.next).toEqual({ type: "closed" });
    expect(yield* rejoined.next).toEqual({ type: "disconnected" });
  }).pipe(Effect.scoped),
);

it.live("refuses missing credentials, the wrong ticket audience and read-only sessions", () =>
  Effect.gen(function* () {
    const { voice } = yield* makeHarness;
    const { url, issueTicket } = yield* serveVoiceRoute(voice);
    expect(yield* refusedStatus(url)).toBe(401);
    expect(yield* refusedStatus(yield* issueTicket(AuthOrchestrationOperateScope, "rpc"))).toBe(
      401,
    );
    expect(yield* refusedStatus(yield* issueTicket(AuthOrchestrationReadScope))).toBe(403);
  }).pipe(Effect.scoped),
);

it.live("ends a streaming call when its authenticated device is revoked", () =>
  Effect.gen(function* () {
    const { voice, service, hearing, hears, turns } = yield* makeHarness;
    const { issueAccess, revokeSession } = yield* serveVoiceRoute(voice);
    const { endpoint, sessionId } = yield* issueAccess();
    const client = yield* openSocket(endpoint);
    yield* client.send(start);
    expect(yield* client.next).toMatchObject({ type: "ready" });
    const ear = yield* Queue.take(hearing);
    yield* client.send(new Uint8Array([0, 0]));
    expect(yield* Queue.take(ear.audio)).toEqual(new Uint8Array([0, 0]));

    expect(yield* revokeSession(sessionId)).toBe(true);
    // An idle socket closes too, only much later.
    expect(yield* client.next.pipe(Effect.timeout("5 seconds"))).toEqual({ type: "disconnected" });
    yield* Deferred.await(ear.closed);
    expect(yield* service.find(threadId)).toEqual(Option.none());
    yield* hears(ear, "Run the checks.");
    expect(yield* Queue.size(turns)).toBe(0);
  }).pipe(Effect.scoped),
);

it.live("closes calls on invalid or oversized frames", () =>
  Effect.gen(function* () {
    const { voice } = yield* makeHarness;
    const { issueTicket } = yield* serveVoiceRoute(voice);
    const noStart = yield* openSocket(yield* issueTicket());
    yield* noStart.send({ type: "stop" });
    expect(yield* noStart.next).toMatchObject({
      type: "closed",
      error: expect.stringContaining("start"),
    });

    for (const data of [
      "{",
      '{"type":"interrupt","replyId":"x","playedMs":-1}',
      " ".repeat(SPEECH_MAX_OPTIONS_BYTES + 1),
      new Uint8Array([1]),
      new Uint8Array(STREAMING_VOICE_MAX_MIC_CHUNK_BYTES + 2),
    ]) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const client = yield* openSocket(yield* issueTicket());
          yield* client.send(start);
          expect(yield* client.next).toMatchObject({ type: "ready" });
          yield* client.send(data);
          expect(yield* client.next).toMatchObject({
            type: "closed",
            error:
              typeof data === "string"
                ? "Invalid live voice command."
                : "Invalid live voice audio chunk.",
          });
          expect(yield* client.next).toEqual({ type: "disconnected" });
        }),
      );
    }
  }).pipe(Effect.scoped),
);

it.live("refuses streaming calls when live voice is disabled by the user or a policy", () =>
  Effect.gen(function* () {
    for (const { policy, error } of [
      { policy: undefined, error: "Live voice is turned off in Settings → Voice." },
      {
        policy: { organization: "Example", lockedSettings: ["liveVoiceEnabled"] },
        error: "Example's policy does not allow live voice.",
      },
      {
        policy: { organization: "Example", lockedSettings: ["liveVoiceEngine"] },
        error: "Example's policy does not allow streaming voice.",
      },
    ]) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { voice, settings } = yield* makeHarnessWith(policy);
          if (policy === undefined) yield* settings.updateSettings({ liveVoiceEnabled: false });
          const { issueTicket } = yield* serveVoiceRoute(voice);
          const client = yield* openSocket(yield* issueTicket());
          yield* client.send(start);
          expect(yield* client.next).toEqual({ type: "closed", error });
        }),
      );
    }
  }),
);

it.live("shares the thread across engines and refuses a rejoin without taking over", () =>
  Effect.gen(function* () {
    const { voice, stopped } = yield* makeHarness;
    const { issueTicket } = yield* serveVoiceRoute(voice);
    const first = yield* openSocket(yield* issueTicket());
    yield* first.send(start);
    const ready = yield* first.next;
    if (typeof ready === "string" || ready.type !== "ready")
      return yield* Effect.die("Expected ready");

    const dialCodex = { threadId, attemptId: otherAttemptId, offerSdp: "test offer" };
    const codex = yield* voice.start(dialCodex);
    expect(codex.answerSdp).toBe("test answer");
    expect(yield* first.next).toEqual({ type: "closed" });

    const rejoin = yield* openSocket(yield* issueTicket());
    yield* rejoin.send({ ...start, threadId: otherThreadId, rejoinOf: ready.callId });
    expect(yield* rejoin.next).toEqual({
      type: "closed",
      error: "Your call moved to a thread that is on a call on another device. End that one first.",
      reason: "on-another-device",
    });
    expect(yield* Queue.size(stopped)).toBe(0);
    const snapshot = yield* voice.subscribe.pipe(Stream.runHead);
    expect(Option.getOrThrow(snapshot)).toMatchObject({
      calls: [{ callId: codex.callId, threadId }],
    });

    const replacement = yield* openSocket(yield* issueTicket());
    yield* replacement.send(start);
    expect(yield* replacement.next).toMatchObject({ type: "ready" });
    expect(yield* Queue.size(stopped)).toBe(1);
    expect(Option.getOrThrow(yield* voice.subscribe.pipe(Stream.runHead))).toMatchObject({
      calls: [],
    });
    expect(
      yield* voice.start({ ...dialCodex, rejoinOf: codex.callId }).pipe(Effect.flip),
    ).toMatchObject({ message: expect.stringContaining("another device") });
    yield* replacement.send({ type: "stop" });
    expect(yield* replacement.next).toEqual({ type: "closed" });
  }).pipe(Effect.scoped),
);

it.effect("previews code by step and pane as the presentation starts", () =>
  Effect.gen(function* () {
    const { presentViaTool, open, hearing, hears, turns } = yield* makeHarness;
    yield* open();
    yield* hears(yield* Queue.take(hearing), "Give me the tour.");
    yield* Queue.take(turns);
    const snippet = {
      kind: "snippet",
      title: "Row",
      language: "rust",
      source: "struct Row {\n  id: u64,\n}",
    };
    const result = yield* presentViaTool({
      steps: [
        {
          say: "A row.",
          stage: {
            show: [
              { ...snippet, pane: 1, startLine: 1, endLine: 2 },
              { ...snippet, title: "Key", source: "type Key = u64;", pane: 2, startLine: 1 },
            ],
          },
        },
        { say: "The last line.", stage: { show: { ...snippet, pane: 1, startLine: 3 } } },
      ],
    });
    expect(result.structuredContent).toMatchObject({
      status: "presenting",
      highlightPreview: [
        "step 1 pane 1: 1 struct Row { … 2 id: u64, | next 3 }",
        "step 1 pane 2: 1 type Key = u64;",
        "step 2 pane 1: 3 }",
      ],
    });
  }).pipe(Effect.scoped),
);

it.live("keeps appended Stage cues paused after barge-in until the agent resumes", () => {
  const records: Array<Record<string, unknown>> = [];
  const logger = Logger.make(({ message }) => {
    const [name, record] = Array.isArray(message) ? message : [message];
    if (name === "live_voice.presentation.step") records.push(record);
  });
  return Effect.gen(function* () {
    const { voice, stage, hearing, hears, turns, presentViaTool } = yield* makeHarness;
    const { issueTicket } = yield* serveVoiceRoute(voice);
    const client = yield* openSocket(yield* issueTicket());
    yield* client.send(start);
    const ready = yield* client.next;
    if (typeof ready === "string" || ready.type !== "ready")
      return yield* Effect.die("Expected ready");
    yield* hears(yield* Queue.take(hearing), "Give me the tour.");
    const { input } = yield* Queue.take(turns);
    expect(yield* client.next).toMatchObject({ type: "transcript-final" });
    const caller = { threadId, runId: input.runId };
    expect(yield* voice.refreshContext(caller)).toMatchObject({
      note: expect.stringContaining("already has its context"),
    });

    const first = {
      say: "First cue.",
      stage: {
        show: [
          { kind: "diff", path: "src/first.ts", pane: 1 },
          { kind: "diff", path: "src/second.ts", pane: 2 },
        ],
      },
    };
    const second = { say: "Second cue.", stage: { close: {} } } as const;
    expect((yield* presentViaTool({ steps: [first, second] })).structuredContent).toMatchObject({
      status: "presenting",
      totalSteps: 2,
    });
    const cue = Effect.fnUntraced(function* (number: number, words: string) {
      const replyId = `${ready.callId}:reply:${number}`;
      expect(yield* client.next).toEqual({ type: "reply-started", replyId });
      expect(yield* client.next).toMatchObject({ type: "reply-text", replyId, delta: words });
      expect(yield* client.next).toBe(words);
      expect(yield* client.next).toEqual({ type: "reply-audio-finished", replyId });
      return replyId;
    });
    const firstReply = yield* cue(1, first.say);
    expect((yield* stage.get(threadId)).panes).toHaveLength(2);
    yield* client.send({ type: "playback-finished", replyId: firstReply });
    const secondReply = yield* cue(2, second.say);
    expect((yield* stage.get(threadId)).panes).toHaveLength(0);

    yield* client.send({ type: "interrupt", replyId: secondReply, playedMs: 100 });
    expect(yield* client.next).toEqual({ type: "reply-interrupted", replyId: secondReply });
    const third = { say: "Appended cue." };
    expect(yield* voice.present({ ...caller, mode: "append", steps: [third] })).toMatchObject({
      status: "paused",
      totalSteps: 2,
    });
    expect(yield* voice.present({ ...caller, resume: true })).toMatchObject({
      status: "presenting",
      totalSteps: 2,
    });
    expect(records).toContainEqual(
      expect.objectContaining({
        stepIndex: 1,
        outcome: "interrupted",
        waitReason: "barge_in",
      }),
    );
    const resumed = yield* cue(3, second.say);
    yield* client.send({ type: "playback-finished", replyId: resumed });
    const appended = yield* cue(4, third.say);
    yield* client.send({ type: "playback-finished", replyId: appended });
    yield* client.send({ type: "stop" });
    expect(yield* client.next).toEqual({ type: "closed" });
  }).pipe(Effect.scoped, Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
});

it.effect("presents on the rejoined call for a request from before the drop", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, orchestrator, presentViaTool, turns } =
      yield* makeHarness;
    const client = yield* open();
    yield* hears(yield* Queue.take(hearing), "Give me the tour.");
    const turn = yield* Queue.take(turns);
    yield* Scope.close(client.scope, Exit.void);

    const again = yield* open({ ...start, rejoinOf: client.call.callId });
    yield* again.until("ready");
    const result = yield* presentViaTool({ steps: [{ say: "Step one." }] });
    expect(result.structuredContent).toMatchObject({ status: "presenting", totalSteps: 1 });
    yield* again.until("reply-audio-finished 1");
    yield* again.played(1);
    // The step was the answer, so this is only for the thread.
    yield* turn.write("summary", "That was the tour.", { done: true });
    yield* turn.end("completed");
    yield* awaitRunEnd(turn);
    yield* hears(yield* Queue.take(hearing), "What is next?");
    const next = yield* Queue.take(turns);
    yield* next.write("answer", "The tests.", { done: true });
    expect(
      (yield* again.until("audio The tests.")).filter((frame) => frame.startsWith("audio ")),
    ).toEqual(["audio The tests."]);
    expect(yield* chatOn(orchestrator, threadId)).toEqual([
      "Give me the tour.",
      "Step one.",
      "That was the tour.",
      "What is next?",
      "The tests.",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("cannot use an ended streaming call's request to change its replacement", () =>
  Effect.gen(function* () {
    const { voice, stage, hearing, hears, open, turns, awaitRunEnd, presentViaTool } =
      yield* makeHarness;
    const original = yield* open();
    yield* original.until("ready");
    yield* hears(yield* Queue.take(hearing), "Give me a tour.");
    const turn = yield* Queue.take(turns);
    const caller = { threadId, runId: turn.input.runId };
    yield* turn.write("answer", "Here is the report.", { done: true });
    yield* original.until("reply-audio-finished 1");
    yield* original.played(1);

    const replacement = yield* open({ ...start, attemptId: otherAttemptId });
    yield* replacement.until("ready");
    yield* original.until("closed");
    expect(yield* voice.refreshContext(caller).pipe(Effect.flip)).toMatchObject({
      message: "There is no live call here to change.",
    });
    expect(
      yield* voice.switchThread({ ...caller, toThreadId: otherThreadId }).pipe(Effect.flip),
    ).toMatchObject({ message: "There is no live call here to change." });
    expect(
      yield* voice.present({
        ...caller,
        steps: [{ say: "A delayed cue.", stage: { show: { kind: "diff", path: "src/late.ts" } } }],
      }),
    ).toMatchObject({ status: "queued_for_call", appliedFirstStage: false });
    expect((yield* stage.get(threadId)).panes).toHaveLength(0);

    yield* turn.end("completed");
    yield* awaitRunEnd(turn);
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "What is waiting for me?");
    const next = yield* Queue.take(turns);
    expect(next.input.message.text).toContain("1 presentation step prepared for this thread");
    expect((yield* presentViaTool({ resume: true })).structuredContent).toMatchObject({
      status: "presenting",
      totalSteps: 1,
    });
    yield* replacement.until("reply-audio-finished 1");
    yield* replacement.interrupt(1);
    yield* replacement.until("reply-interrupted 1");
    yield* next.write("answer", "The end.", { done: true });
    yield* next.end("completed");
    yield* awaitRunEnd(next);
    yield* hears(ear, "Keep going.");
    const resumed = yield* Queue.take(turns);
    expect(resumed.input.message.text).toContain("Your presentation stopped during step 1 of 1");
    expect((yield* presentViaTool({ resume: true })).structuredContent).toMatchObject({
      status: "presenting",
      totalSteps: 1,
    });
    const frames = yield* replacement.until("audio A delayed cue.");
    const marker = frames.find((event) => event.startsWith("reply-started "));
    const reply = Number(marker?.split(" ").at(-1));
    expect(reply).toBeGreaterThan(1);
    yield* replacement.until(`reply-audio-finished ${reply}`);
    yield* replacement.played(reply);
    yield* resumed.write("summary", "The tour is over.", { done: true });
    yield* resumed.end("completed");
    yield* awaitRunEnd(resumed);
    yield* hears(ear, "What should I run?");
    const followup = yield* Queue.take(turns);
    yield* followup.write("answer", "Run the checks.", { done: true });
    expect(
      (yield* replacement.until("audio Run the checks.")).filter((frame) =>
        frame.startsWith("audio "),
      ),
    ).toEqual(["audio Run the checks."]);
  }).pipe(Effect.scoped),
);

it.effect(
  "resolves a Codex request on the original call after it moves past a streaming call",
  () =>
    Effect.gen(function* () {
      const { voice, realtimeThreads, emitRealtime, turns, open } = yield* makeHarness;
      const codex = yield* voice.start({ threadId, attemptId, offerSdp: "test offer" });
      yield* emitRealtime({
        type: "item",
        threadId: yield* Queue.take(realtimeThreads),
        item: {
          type: "handoff_request",
          handoff_id: "codex-tour",
          input_transcript: "Show me the changes.",
        },
      });
      const turn = yield* Queue.take(turns);
      expect(
        yield* voice.switchThread({ threadId, callId: codex.callId, toThreadId: otherThreadId }),
      ).toMatchObject({ status: "switched" });
      yield* (yield* open()).until("ready");

      const caller = { threadId, runId: turn.input.runId };
      expect(yield* voice.refreshContext(caller)).toMatchObject({
        thread: { threadId: otherThreadId },
        contextUpdated: true,
      });
      expect(yield* voice.switchThread({ ...caller, toThreadId: otherThreadId })).toMatchObject({
        status: "already-there",
      });
      expect(
        yield* voice.present({ ...caller, steps: [{ say: "This was the Codex request." }] }),
      ).toMatchObject({ status: "queued_for_call" });
    }).pipe(Effect.scoped),
);

it.effect("keeps the moved Codex call's rejoin pointed at the thread taken over by streaming", () =>
  Effect.gen(function* () {
    const { voice, service, open } = yield* makeHarness;
    const dial = { threadId, attemptId, offerSdp: "test offer" };
    const codex = yield* voice.start(dial);
    expect(
      yield* voice.switchThread({ threadId, callId: codex.callId, toThreadId: otherThreadId }),
    ).toMatchObject({ status: "switched" });
    const streaming = yield* open({ ...start, threadId: otherThreadId });
    yield* streaming.until("ready");
    const rejoin = yield* voice
      .start({
        ...dial,
        attemptId: otherAttemptId,
        rejoinOf: codex.callId,
      })
      .pipe(Effect.flip);
    expect(rejoin.message).toBe(
      "Your call moved to a thread that is on a call on another device. End that one first.",
    );
    expect(Option.getOrThrow(yield* voice.subscribe.pipe(Stream.runHead))).toMatchObject({
      calls: [],
    });
    expect(Option.getOrThrow(yield* service.find(otherThreadId))).toBe(streaming.call);
  }).pipe(Effect.scoped),
);

it.effect(
  "does not let a delayed streaming presentation start after barge-in or replace a newer deck",
  () =>
    Effect.gen(function* () {
      const { voice, open, hearing, hears, turns, delayPromptRead } = yield* makeHarness;
      const client = yield* open();
      yield* client.until("ready");
      yield* hears(yield* Queue.take(hearing), "Start the tour.");
      const { input } = yield* Queue.take(turns);
      const caller = { threadId, runId: input.runId };
      yield* voice.present({ ...caller, steps: [{ say: "Original cue." }] });
      yield* client.until("reply-audio-finished 1");

      const reading = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      delayPromptRead(
        Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(release))),
      );
      const late = yield* voice
        .present({ ...caller, steps: [{ say: "Late cue." }] })
        .pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      yield* client.interrupt(1);
      yield* client.until("reply-interrupted 1");
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(late)).toMatchObject({ status: "paused" });

      const readingAgain = yield* Deferred.make<void>();
      const releaseAgain = yield* Deferred.make<void>();
      delayPromptRead(
        Deferred.succeed(readingAgain, undefined).pipe(
          Effect.andThen(Deferred.await(releaseAgain)),
        ),
      );
      const older = yield* voice
        .present({ ...caller, steps: [{ say: "Older cue." }] })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(readingAgain);
      expect(yield* voice.present({ ...caller, steps: [{ say: "Newer cue." }] })).toMatchObject({
        status: "presenting",
      });
      yield* Deferred.succeed(releaseAgain, undefined);
      expect(yield* Fiber.join(older)).toMatchObject({
        message: "A presentation that was asked for later has taken the place of this one.",
      });
      expect(yield* client.until("reply-audio-finished 2")).toContain("audio Newer cue.");
    }).pipe(Effect.scoped),
);

it.effect.each(["with a summary", "without a summary", "with appended cues"] as const)(
  "keeps the tool's three cues together when the turn ends %s",
  (ending) =>
    Effect.gen(function* () {
      const { awaitRunEnd, hearing, hears, open, orchestrator, turns, presentViaTool } =
        yield* makeHarness;
      const client = yield* open();
      const ear = yield* Queue.take(hearing);
      yield* hears(ear, "Walk me through the changes.");
      const turn = yield* Queue.take(turns);
      const cueWords = ["First step.", "Second step.", "Third step."];
      const result = yield* presentViaTool({ steps: cueWords.map((say) => ({ say })) });
      expect(result.structuredContent).toMatchObject({ status: "presenting", totalSteps: 3 });

      const first = yield* client.until("reply-audio-finished 1");
      expect(first).toContain("audio First step.");
      const steps = ending === "with appended cues" ? [...cueWords, "Appended step."] : cueWords;
      if (ending === "with appended cues") {
        const appended = yield* presentViaTool({ mode: "append", steps: [{ say: steps[3] }] });
        expect(appended.structuredContent).toMatchObject({ status: "presenting", totalSteps: 4 });
      }
      if (ending !== "without a summary")
        yield* turn.write("summary", "That was the short tour.", { done: true });
      yield* turn.end("completed");
      yield* awaitRunEnd(turn);

      const during = Effect.fnUntraced(function* (from: number, words: string) {
        yield* client.played(from);
        const frames = yield* client.until(`audio ${words}`);
        expect(frames.filter((event) => event.startsWith("audio "))).toEqual([`audio ${words}`]);
        const marker = frames.find((event) => event.startsWith("reply-started "));
        const reply = Number(marker?.split(" ").at(-1));
        expect(reply).toBeGreaterThan(0);
        expect(reply).not.toBe(from);
        yield* client.until(`reply-audio-finished ${reply}`);
        return reply;
      });
      let last = 1;
      for (const words of steps.slice(1)) last = yield* during(last, words);
      yield* client.played(last);
      yield* awaitRow(orchestrator, threadId, steps.at(-1)!);
      yield* hears(ear, "What should I check next?");
      const question = yield* Queue.take(turns);
      yield* question.write("next", "Check the logs.", { done: true });
      const answer = yield* client.until("audio Check the logs.");
      expect(answer.filter((event) => event.startsWith("audio "))).toHaveLength(1);
      const isOfStep = (text: string) => /step|Stopped/.test(text);
      expect((yield* chatOn(orchestrator, threadId)).filter(isOfStep)).toEqual(steps);
    }).pipe(Effect.scoped),
);

it.effect.each([
  ["it was played to its end", "after step 1 of 2", 1],
  ["it was the last one, and played", undefined, 0],
  ["the client says nothing", "during step 1 of 2", 2],
] as const)("settles a step that the next request comes over when %s", ([how, stopped, left]) =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, orchestrator, turns, voice } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Walk me through it.");
    const walk = yield* Queue.take(turns);
    const caller = { threadId, runId: walk.input.runId };
    const steps = [{ say: "Step one." }, { say: "Step two." }];
    yield* voice.present({ ...caller, steps: how.includes("last") ? steps.slice(0, 1) : steps });
    yield* client.until("reply-audio-finished 1");
    yield* walk.write("final", "It is on the call.", { done: true });
    yield* walk.end("completed");
    yield* awaitRunEnd(walk);
    yield* TestClock.adjust("3 seconds");

    // The end of the step is on its way, and too late for the client to interrupt it.
    yield* hears(ear, "What should I run?");
    yield* client.until("transcript-final What should I run?");
    if (how === "the client says nothing") {
      yield* TestClock.adjust(1_999);
      expect(yield* Queue.size(turns)).toBe(0);
      yield* TestClock.adjust(1);
      yield* client.until("reply-interrupted 1");
    } else yield* client.played(1);
    const next = yield* Queue.take(turns);
    const note = "Your presentation stopped";
    if (stopped === undefined) expect(next.input.message.text).not.toContain(note);
    else expect(next.input.message.text).toContain(`${note} ${stopped},`);
    expect(yield* chatOn(orchestrator, threadId)).toEqual([
      "Walk me through it.",
      "It is on the call.",
      stopped === undefined ? "Step one." : `Step one.\n\n*Stopped ${stopped}.*`,
      "What should I run?",
    ]);
    yield* next.write("answer", "Run the checks.", { done: true });
    yield* next.end("completed");
    yield* awaitRunEnd(next);
    // The first request has had its answer.
    const spoken = yield* client.until("audio Run the checks.");
    expect(spoken.filter((line) => line.startsWith("audio "))).toEqual(["audio Run the checks."]);

    yield* hears(ear, "Keep going.");
    const goOn = yield* Queue.take(turns);
    const resumed = voice.present({ threadId, runId: goOn.input.runId, resume: true });
    if (left === 0) yield* Effect.flip(resumed);
    else expect(yield* resumed).toMatchObject({ status: "presenting", totalSteps: left });
  }).pipe(Effect.scoped),
);

it.effect("goes on with an interrupted presentation without another agent turn", () =>
  Effect.gen(function* () {
    const { deciding, enableRouting, hearing, hears, open, steers, turns, voice } =
      yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Walk me through it.");
    const walk = yield* Queue.take(turns);
    yield* voice.present({ threadId, runId: walk.input.runId, steps: [{ say: "Take a look." }] });
    yield* client.until("reply-audio-finished 1");
    yield* client.interrupt(1);
    yield* client.until("reply-interrupted 1");
    yield* enableRouting;
    const before = client.rows.length;
    yield* hears(ear, "Go on.", "paused");
    yield* Deferred.succeed(yield* Queue.take(deciding), {
      viewport_action: ["resume_presentation", 0.67],
      work: 0.07,
    });
    yield* TestClock.adjust(0);
    expect(client.rows).toHaveLength(before);
    yield* hears(ear, "Go on.");
    const resumed = yield* Effect.raceFirst(
      Effect.as(client.until("audio Take a look."), true),
      Effect.as(Queue.take(steers), false),
    );
    expect(resumed).toBe(true);
    expect(Queue.sizeUnsafe(turns)).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("skips an unheard answer when the rest of the request goes to the agent", () =>
  Effect.gen(function* () {
    const {
      awaitRunEnd,
      deciding,
      enableRouting,
      hearing,
      hears,
      open,
      orchestrator,
      presentViaTool,
      script,
      turns,
    } = yield* makeHarness;
    const client = yield* open(undefined, true);
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "How does it work?");
    const first = yield* Queue.take(turns);
    yield* hears(ear, "And show", "partial");
    yield* client.until("transcript-partial And show");
    const audio = yield* Deferred.make<void>();
    script.audio = Deferred.await(audio);
    yield* first.write("intro", "Let me explain.", { done: true });
    yield* answerWith(first, "There are two parts.", awaitRunEnd);
    yield* enableRouting;
    yield* hears(ear, "And show me the changes.");
    yield* Queue.take(deciding);
    yield* TestClock.adjust("500 millis");
    yield* Deferred.succeed(audio, undefined);
    yield* TestClock.adjust("100 millis");
    const walk = yield* Queue.take(turns);
    yield* walk.write("intro", "Here we go.", { done: true });
    yield* client.until("audio Here we go.");
    yield* presentViaTool({ steps: [{ say: "Step one." }] });
    yield* client.until("audio Step one.");
    expect(client.rows.map(([text]) => text)).toEqual([
      "How does it work?",
      "And show me the changes.",
      "Here we go.",
      "Step one.",
    ]);
    expect(walk.input.message.text).toContain("The user did not hear your last 2 replies");
    expect((yield* chatOn(orchestrator, threadId)).slice(0, 4)).toEqual([
      "How does it work?",
      "Let me explain.",
      "There are two parts.",
      "And show me the changes.",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("still reads what the agent adds after an unheard reply, even on rejoin", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, deciding, enableRouting, hearing, hears, open, turns } =
      yield* makeHarness;
    const muted = {
      ...start,
      repliesMuted: true,
      runConfig: { ...start.runConfig, modelSelection: selection("claude") },
    };
    const client = yield* open(muted);
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Run the tests.");
    const first = yield* Queue.take(turns);
    yield* hears(ear, "And the", "partial");
    yield* client.until("transcript-partial And the");
    yield* first.write("a", "Running them. ");
    yield* TestClock.adjust(0);
    yield* enableRouting;
    yield* hears(ear, "And the linter.");
    yield* client.until("transcript-final And the linter.");
    yield* Queue.take(deciding);
    expect(client.rows).toHaveLength(2);
    // The request is sent even if the connection drops during routing.
    yield* Scope.close(client.scope, Exit.void);
    const back = yield* open({ ...muted, rejoinOf: client.call.callId }, true);
    yield* TestClock.adjust("2 minutes");
    yield* first.write("a", "Running them. All tests pass.", { done: true });
    yield* first.end("completed");
    yield* awaitRunEnd(first);
    const second = yield* Queue.take(turns);
    expect(second.input.message.text).toContain("The user did not hear your last reply");
    yield* second.write("b", "The linter is clean.", { done: true });
    yield* back.until("reply-audio-finished 2");
    expect(back.rows.map(([text]) => text)).toEqual(["All tests pass.", "The linter is clean."]);
  }).pipe(Effect.scoped),
);

it.effect("keeps a waiting answer when the fast model only changes the zoom", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, deciding, enableRouting, hearing, hears, open, stage, turns } =
      yield* makeHarness;
    const before = yield* stage.show(threadId, {
      kind: "diagram",
      source: "graph LR; A-->B",
      title: "Plan",
    });
    const client = yield* open(undefined, true);
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Explain the plan.");
    const first = yield* Queue.take(turns);
    yield* enableRouting;
    yield* hears(ear, "Zoom in", "paused");
    const early = yield* Queue.take(deciding);
    yield* answerWith(first, "There are two parts.", awaitRunEnd);
    yield* hears(ear, "Zoom in");
    yield* client.until("transcript-final Zoom in");
    yield* TestClock.adjust("400 millis");
    expect(client.rows).toHaveLength(2);
    yield* Deferred.succeed(early, decisionAnswer("zoom_in", false));
    const frames = yield* client.until("audio The diagram is larger.");
    expect(frames).toContain("audio There are two parts.");
    expect((yield* stage.get(threadId)).revision).toBe(before.revision + 1);
    expect(Queue.sizeUnsafe(turns)).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect(
  "keeps the first visual back until the earlier answer and the introduction have played",
  () =>
    Effect.gen(function* () {
      const { awaitRunEnd, hearing, hears, open, presentViaTool, script, stage, turns } =
        yield* makeHarness;
      const client = yield* open();
      const ear = yield* Queue.take(hearing);
      yield* hears(ear, "How does it work?");
      const first = yield* Queue.take(turns);
      yield* answerWith(first, "There are two parts.", awaitRunEnd);
      // This answer is playing already. The client does not interrupt it.
      yield* client.until("reply-audio-finished 1");
      yield* hears(ear, "Show me the changes too.");
      const walk = yield* Queue.take(turns);
      expect(walk.input.message.text).not.toContain("The user did not hear");

      const ready = yield* Deferred.make<void>();
      const intro = yield* Deferred.make<void>();
      script.audio = Deferred.succeed(ready, undefined).pipe(Effect.andThen(Deferred.await(intro)));
      yield* walk.write("intro", "Here we go.", { done: true });
      yield* Deferred.await(ready);
      const step = { say: "Step one.", stage: { show: { kind: "diff", path: "src/a.ts" } } };
      const result = yield* presentViaTool({ steps: [step] });
      expect(result.structuredContent).toMatchObject({ status: "presenting" });
      yield* TestClock.adjust("30 seconds");
      expect((yield* stage.get(threadId)).panes).toHaveLength(0);
      yield* client.played(1);
      yield* TestClock.adjust(0);
      expect((yield* stage.get(threadId)).panes).toHaveLength(0);
      yield* Deferred.succeed(intro, undefined);
      yield* client.until("reply-audio-finished 2");
      expect((yield* stage.get(threadId)).panes).toHaveLength(0);
      yield* client.played(2);
      yield* client.until("audio Step one.");
      expect((yield* stage.get(threadId)).panes).toHaveLength(1);
    }).pipe(Effect.scoped),
);

it.effect.each([
  "an earlier reply ends",
  "an interruption of an earlier reply comes late",
  "words come to nothing",
  "the same words are repeated",
] as const)("does not stop a presentation that has just begun when %s", (how) =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, turns, voice } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Is the build green?");
    const first = yield* Queue.take(turns);
    yield* first.write("a", "It is green.", { done: true });
    yield* client.until("reply-audio-finished 1");
    yield* first.end("completed");
    yield* awaitRunEnd(first);
    if (how === "words come to nothing") yield* client.played(1);
    // Said over that reply, which this client does not interrupt.
    yield* hears(ear, "Walk me through it.");
    const walk = yield* Queue.take(turns);
    yield* client.until("transcript-final Walk me through it.");
    if (how === "the same words are repeated") {
      yield* client.played(1);
      yield* hears(ear, "And then", "partial");
      yield* client.until("transcript-partial And then");
      yield* TestClock.adjust("3 seconds");
    } else yield* TestClock.adjust("1600 millis");
    yield* voice.present({ threadId, runId: walk.input.runId, steps: [{ say: "Step one." }] });
    yield* walk.write("b", "On it.", { done: true });

    if (how === "an earlier reply ends") yield* client.played(1);
    if (how === "an interruption of an earlier reply comes late") yield* client.interrupt(1);
    if (how === "the same words are repeated") yield* hears(ear, "And then", "partial");
    if (how === "words come to nothing") {
      yield* hears(ear, "Uh the", "partial");
      yield* client.until("transcript-partial Uh the");
      yield* hears(ear, "", "partial");
    }
    const frames = yield* client.until("audio Step one.");
    expect(frames.filter((line) => line.startsWith("audio "))).toEqual(["audio Step one."]);
  }).pipe(Effect.scoped),
);

it.effect.each(["before it was asked for", "before it was spoken", "over earlier audio"] as const)(
  "keeps a presentation back while the user talks, when they began %s",
  (when) =>
    Effect.gen(function* () {
      const { hearing, hears, open, script, stage, steers, turns, voice } = yield* makeHarness;
      const client = yield* open();
      const ear = yield* Queue.take(hearing);
      yield* hears(ear, "Walk me through it.");
      const walk = yield* Queue.take(turns);
      yield* client.until("transcript-final Walk me through it.");
      const present = voice.present({
        threadId,
        runId: walk.input.runId,
        steps: [{ say: "Step one.", stage: { show: { kind: "diff", path: "src/a.ts" } } }],
      });
      if (when.includes("earlier")) {
        yield* walk.write("intro", "Here we go.", { done: true });
        yield* client.until("reply-audio-finished 1");
        yield* present;
      }
      const synthesized = yield* Deferred.make<void>();
      const reached = yield* Deferred.make<void>();
      script.audio = Deferred.succeed(reached, undefined).pipe(
        Effect.andThen(Deferred.await(synthesized)),
      );
      if (when.includes("spoken")) {
        yield* present;
        yield* Deferred.await(reached);
      }
      yield* hears(ear, "And the", "partial");
      yield* client.until("transcript-partial And the");
      if (when.includes("earlier")) {
        yield* client.interrupt(1);
        yield* client.until("reply-interrupted 1");
      }
      if (when.includes("asked")) expect(yield* present).toMatchObject({ status: "presenting" });
      yield* Deferred.succeed(synthesized, undefined);
      // They pause in the middle of the sentence, which a provider commits only after this long.
      yield* TestClock.adjust("2500 millis");
      // The Stage does not change under someone who talks either.
      if (!when.includes("spoken")) expect((yield* stage.get(threadId)).panes).toHaveLength(0);
      yield* hears(ear, "And the tests, please.");
      const next = yield* Queue.take(steers);
      expect(next.message.text).toContain("Your presentation stopped before step 1 of 1,");
      expect(yield* voice.present({ threadId, runId: next.runId, resume: true })).toMatchObject({
        status: "presenting",
        totalSteps: 1,
      });
      const frames = yield* client.until("audio Step one.");
      // Nothing began before it was final, only to be cut off.
      expect(frames.map((line) => line.split(" ")[0])).toEqual([
        "transcript-final",
        "reply-started",
        "reply-text",
        "audio",
      ]);
    }).pipe(Effect.scoped),
);

it.effect.each([
  "a noise is taken for a word",
  "an interruption of an earlier reply comes late",
] as const)("begins a presentation when %s while it is being prepared", (how) =>
  Effect.gen(function* () {
    const { delayPromptRead, hearing, hears, open, turns, voice } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Walk me through it.");
    const { input, write } = yield* Queue.take(turns);
    yield* write("a", "Let me look.", { done: true });
    yield* client.until("reply-audio-finished 1");
    const reading = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    delayPromptRead(
      Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(release))),
    );
    const presenting = yield* voice
      .present({ threadId, runId: input.runId, steps: [{ say: "Step one." }] })
      .pipe(Effect.forkChild);
    yield* Deferred.await(reading);
    if (how === "a noise is taken for a word") {
      yield* client.played(1);
      yield* hears(ear, "Uh the", "partial");
      yield* hears(ear, "", "partial");
      yield* client.until("transcript-partial ");
    } else {
      yield* client.interrupt(1);
      yield* client.until("reply-interrupted 1");
    }
    yield* Deferred.succeed(release, undefined);
    expect(yield* Fiber.join(presenting)).toMatchObject({ status: "presenting" });
    yield* client.until("audio Step one.");
  }).pipe(Effect.scoped),
);

it.effect("tells a thread nothing of a presentation that the call has just left behind", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, service, turns, voice } = yield* makeHarness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    yield* hears(ear, "Walk me through it.");
    const { input } = yield* Queue.take(turns);
    yield* voice.present({ threadId, runId: input.runId, steps: [{ say: "Step one." }] });
    yield* client.until("reply-audio-finished 1");
    yield* client.interrupt(1);
    yield* client.until("reply-interrupted 1");
    // The call is there, and whoever moved it has not finished yet.
    const call = Option.getOrThrow(yield* service.find(threadId));
    const { move } = call;
    const finish = yield* Deferred.make<void>();
    Object.assign(call, {
      move: (...to: Parameters<typeof move>) => Effect.tap(move(...to), Deferred.await(finish)),
    });
    const moving = yield* voice
      .switchThread({ threadId, callId: call.callId, toThreadId: otherThreadId })
      .pipe(Effect.forkScoped);
    yield* client.until(`switched ${otherThreadId}`);
    yield* hears(ear, "Any new results?");
    const next = yield* Queue.take(turns);
    expect(next.input.threadId).toBe(otherThreadId);
    expect(next.input.message.text).not.toContain("Your presentation");
    yield* Deferred.succeed(finish, undefined);
    yield* Fiber.join(moving);
  }).pipe(Effect.scoped),
);

it.effect("keeps a presentation that is interrupted and goes on, and its highlights, right", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    const { awaitRunEnd, hearing, hears, open, orchestrator, presentViaTool, stage, turns } =
      harness;
    const client = yield* open();
    const ear = yield* Queue.take(hearing);
    const chat = chatOn(orchestrator, threadId);
    const flow = { kind: "diagram", title: "Flow" } as const;
    const lit = Effect.map(stage.get(threadId), ({ panes }) => {
      const item = panes[0]?.items[0];
      return item?.kind === "diagram" ? item.highlightNodes : undefined;
    });
    const say = Effect.fnUntraced(function* (words: string) {
      const frames = yield* client.until(`audio ${words}`);
      const started = frames.findLast((line) => line.startsWith("reply-started "));
      const reply = Number(started?.split(" ").at(-1));
      yield* client.until(`reply-audio-finished ${reply}`);
      return reply;
    });
    const answer = Effect.fnUntraced(function* (turn: ModelTurn, words: string) {
      yield* turn.write("answer", words, { done: true });
      yield* turn.end("completed");
      yield* awaitRunEnd(turn);
    });
    // The agent has highlighted something itself, on a phone.
    const window = { sheet: "closed", scalesCode: true } as const;
    yield* stage.syncFromClient(threadId, { baseRevision: 0, window });
    const source = "graph TD; A-->B-->C";
    yield* stage.show(threadId, { ...flow, source, highlightNodes: ["C"] });

    yield* hears(ear, "Walk me through it.");
    const walk = yield* Queue.take(turns);
    expect(walk.input.message.text).toContain("draw diagrams top to bottom");
    yield* presentViaTool({
      steps: [
        { say: "First the gateway.", stage: { show: { ...flow, highlightNodes: ["A"] } } },
        { say: "Then the worker.", stage: { show: { ...flow, highlightNodes: ["B"] } } },
        { say: "That is all." },
      ],
    });
    yield* answer(walk, "It is on the call.");
    const first = yield* say("First the gateway.");
    expect(yield* lit).toEqual(["A"]);

    // The request is there before the client can say how much of the step was heard.
    yield* hears(ear, "Wait, what does it do?");
    yield* client.until("transcript-final Wait, what does it do?");
    yield* client.interrupt(first);
    const wait = yield* Queue.take(turns);
    expect(wait.input.message.text).toContain("[Your presentation stopped during step 1 of 3,");
    expect(yield* lit).toBeUndefined();
    const before = ["Walk me through it.", "It is on the call."];
    expect(yield* chat).toEqual([
      ...before,
      "First the gateway.\n\n*Stopped during step 1 of 3.*",
      "Wait, what does it do?",
    ]);
    yield* answer(wait, "It takes requests.");
    yield* client.played(yield* say("It takes requests."));

    // Something else hears nothing of it, and the agent highlights another node for that.
    yield* hears(ear, "Are the tests green?");
    const other = yield* Queue.take(turns);
    expect(other.input.message.text).not.toContain("Your presentation");
    yield* stage.show(threadId, { ...flow, highlightNodes: ["A", "C"] });
    yield* answer(other, "They are.");
    yield* client.played(yield* say("They are."));

    yield* hears(ear, "Keep going.");
    const goOn = yield* Queue.take(turns);
    expect((yield* presentViaTool({ resume: true })).structuredContent).toMatchObject({
      status: "presenting",
      totalSteps: 3,
    });
    yield* answer(goOn, "It goes on.");
    const again = yield* say("First the gateway.");
    expect(yield* lit).toEqual(["A"]);
    expect((yield* chat)[2]).toBe("First the gateway.");
    yield* client.played(again);
    const second = yield* say("Then the worker.");
    expect(yield* lit).toEqual(["B"]);
    yield* client.played(second);
    yield* client.played(yield* say("That is all."));
    yield* awaitRow(orchestrator, threadId, "That is all.");
    expect(yield* chat).toEqual([
      ...before,
      "First the gateway.",
      "Wait, what does it do?",
      "It takes requests.",
      "Are the tests green?",
      "They are.",
      "Keep going.",
      "It goes on.",
      "Then the worker.",
      "That is all.",
    ]);
    expect(yield* lit).toBeUndefined();
    // The client knows the row that a step has, both times.
    const { messages } = yield* orchestrator.getThreadProjection(threadId);
    const row = messages.find(({ text }) => text === "First the gateway.")?.id;
    const steps = client.rows.filter(([text]) => text === "First the gateway.");
    expect(steps.map(([, messageId]) => messageId)).toEqual([row, row]);
  }).pipe(Effect.scoped),
);

it.effect.each([
  ["the agent moves the call", "1 second"],
  ["the user hangs up", "1 second"],
  ["the connection drops", "1 second"],
  ["another one replaces it", "1 second"],
  ["another one replaces it at once", 0],
] as const)("keeps on its thread what was heard of a presentation when %s", ([how, heardFor]) =>
  Effect.gen(function* () {
    const { hearing, hears, open, orchestrator, turns, voice } = yield* makeHarness;
    const client = yield* open();
    yield* hears(yield* Queue.take(hearing), "Walk me through it.");
    const { input } = yield* Queue.take(turns);
    const caller = { threadId, runId: input.runId };
    yield* voice.present({ ...caller, steps: [{ say: "Step one." }, { say: "Step two." }] });
    yield* client.until("reply-audio-finished 1");
    yield* TestClock.adjust(heardFor);
    const other = voice
      .present({ ...caller, steps: [{ say: "Better so." }] })
      .pipe(
        Effect.andThen(client.until("reply-audio-finished 2")),
        Effect.andThen(client.played(2)),
      );
    yield* {
      "the agent moves the call": voice.switchThread({ ...caller, toThreadId: otherThreadId }),
      "the user hangs up": client.call.handle({ type: "stop" }),
      "the connection drops": Scope.close(client.scope, Exit.void),
      "another one replaces it": other,
      "another one replaces it at once": other,
    }[how];
    const cut = "Step one.\n\n*Stopped during step 1 of 2.*";
    const isReplaced = how.startsWith("another");
    yield* awaitRow(orchestrator, threadId, isReplaced ? "Better so." : cut);
    expect(yield* chatOn(orchestrator, threadId)).toEqual([
      "Walk me through it.",
      ...(heardFor === 0 ? [] : [cut]),
      ...(isReplaced ? ["Better so."] : []),
    ]);
    expect(yield* chatOn(orchestrator, otherThreadId)).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect.each([
  "the user hangs up",
  "the connection drops",
  "the user interrupts it and then hangs up",
] as const)("goes on with a presentation on the next call after %s", (how) =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, orchestrator, presentViaTool, turns } =
      yield* makeHarness;
    const client = yield* open();
    const say = Effect.fnUntraced(function* ({ until }: typeof client, words: string) {
      const frames = yield* until(`audio ${words}`);
      const started = frames.findLast((line) => line.startsWith("reply-started "));
      const reply = Number(started?.split(" ").at(-1));
      yield* until(`reply-audio-finished ${reply}`);
      return reply;
    });
    yield* hears(yield* Queue.take(hearing), "Walk me through it.");
    const walk = yield* Queue.take(turns);
    const steps = ["Step one.", "Step two.", "Step three."].map((words) => ({ say: words }));
    yield* presentViaTool({ steps });
    yield* walk.end("completed");
    yield* awaitRunEnd(walk);
    yield* client.played(yield* say(client, "Step one."));
    const second = yield* say(client, "Step two.");
    yield* TestClock.adjust("1 second");
    const cut = "Step two.\n\n*Stopped during step 2 of 3.*";
    if (how.includes("interrupts")) {
      yield* client.interrupt(second);
      yield* awaitRow(orchestrator, threadId, cut);
    }
    yield* how === "the connection drops"
      ? Scope.close(client.scope, Exit.void)
      : client.call.handle({ type: "stop" });
    yield* awaitRow(orchestrator, threadId, cut);

    const next = yield* open(
      how === "the connection drops" ? { ...start, rejoinOf: client.call.callId } : start,
    );
    yield* hears(yield* Queue.take(hearing), "Go on.");
    const goOn = yield* Queue.take(turns);
    expect(goOn.input.message.text).toContain("[2 presentation steps left ");
    expect((yield* presentViaTool({ resume: true })).structuredContent).toMatchObject({
      status: "presenting",
      totalSteps: 2,
    });
    // It begins with the one that was cut off, and says none that was heard.
    yield* next.played(yield* say(next, "Step two."));
    yield* next.played(yield* say(next, "Step three."));
    yield* awaitRow(orchestrator, threadId, "Step three.");
    expect(yield* chatOn(orchestrator, threadId)).toEqual([
      "Walk me through it.",
      "Step one.",
      "Step two.",
      "Go on.",
      "Step three.",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("leaves steps waiting when the call ends while they are looked up to go on", () =>
  Effect.gen(function* () {
    const { hearing, hears, open, turns, voice } = yield* makeHarness;
    yield* voice.present({ threadId, runId: null, steps: [{ say: "Step one." }] });
    const client = yield* open();
    yield* hears(yield* Queue.take(hearing), "Show me what you found.");
    const { input } = yield* Queue.take(turns);
    const { answerFor } = client.call;
    const [asked, gate] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    Object.assign(client.call, {
      answerFor: (runId: RunId) =>
        Deferred.succeed(asked, undefined).pipe(
          Effect.andThen(Deferred.await(gate)),
          Effect.andThen(answerFor(runId)),
        ),
    });
    const resuming = yield* voice
      .present({ threadId, runId: input.runId, resume: true })
      .pipe(Effect.forkChild);
    yield* Deferred.await(asked);
    yield* client.call.handle({ type: "stop" });
    yield* Deferred.succeed(gate, undefined);
    const waiting = { status: "queued_for_call", totalSteps: 1 };
    expect(yield* Fiber.join(resuming)).toMatchObject(waiting);
    expect(yield* voice.present({ threadId, runId: null, resume: true })).toMatchObject(waiting);
  }).pipe(Effect.scoped),
);

it.effect("does not bring back the steps of an earlier call after a newer presentation", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, orchestrator, stage, turns, voice } =
      yield* makeHarness;
    const client = yield* open();
    yield* hears(yield* Queue.take(hearing), "Walk me through it.");
    const walk = yield* Queue.take(turns);
    const old = [{ say: "Step one." }, { say: "Step two." }];
    yield* voice.present({ threadId, runId: walk.input.runId, steps: old });
    yield* walk.end("completed");
    yield* awaitRunEnd(walk);
    yield* client.until("reply-audio-finished 1");
    // The call takes long to wind up its presentation.
    const { history } = stage;
    const [winding, gate] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    Object.assign(stage, {
      history: (id: ThreadId) => {
        Object.assign(stage, { history });
        return Deferred.succeed(winding, undefined).pipe(
          Effect.andThen(Deferred.await(gate)),
          Effect.andThen(history(id)),
        );
      },
    });
    yield* client.call.handle({ type: "stop" });
    yield* Deferred.await(winding);

    const next = yield* open({ ...start, attemptId: otherAttemptId }, true);
    yield* hears(yield* Queue.take(hearing), "Start over, but shorter.");
    const { input } = yield* Queue.take(turns);
    yield* voice.present({ threadId, runId: input.runId, steps: [{ say: "Better so." }] });
    yield* next.until("audio Better so.");
    yield* awaitRow(orchestrator, threadId, "Better so.");
    yield* Deferred.succeed(gate, undefined);
    yield* TestClock.adjust("1 second");
    const { message } = yield* Effect.flip(voice.present({ threadId, runId: null, resume: true }));
    expect(message).toBe("There is no presentation to resume.");
  }).pipe(Effect.scoped),
);

it.effect("speaks the final reply when the tool's first cue is interrupted before playback", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, orchestrator, turns, presentViaTool } =
      yield* makeHarness;
    const client = yield* open();
    yield* hears(yield* Queue.take(hearing), "Give me the tour.");
    const turn = yield* Queue.take(turns);
    const result = yield* presentViaTool({ steps: [{ say: "This cue will be interrupted." }] });
    expect(result.structuredContent).toMatchObject({ status: "presenting" });
    yield* client.until("reply-audio-finished 1");
    yield* turn.write("summary", "Here is the short version.", { done: true });
    yield* turn.end("completed");
    yield* awaitRunEnd(turn);
    yield* client.call.handle({
      type: "interrupt",
      replyId: `${client.call.callId}:reply:1`,
      playedMs: 0,
    });
    const frames = yield* client.until("audio Here is the short version.");
    expect(frames[0]).toBe("reply-interrupted 1");
    expect(yield* chatOn(orchestrator, threadId)).toEqual([
      "Give me the tour.",
      "Here is the short version.",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("keeps the session for a call whose predecessor is still unwinding", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, held, open, orchestrator, script, sessions, turns } =
      yield* makeHarness;
    const first = yield* open();
    yield* hears(yield* Queue.take(hearing), "Hello there");
    const turn = yield* Queue.take(turns);
    yield* turn.end("completed");
    yield* awaitRunEnd(turn);
    const { providerSessions } = yield* orchestrator.getThreadProjection(threadId);
    yield* first.call.handle({ type: "stop" });

    // Its microphone connection closes before its hold on the session, and slowly.
    const unwound = yield* Deferred.make<void>();
    script.disconnect = Deferred.await(unwound);
    const dropped = yield* open();
    const ear = yield* Queue.take(hearing);
    script.disconnect = Effect.void;
    yield* Scope.close(dropped.scope, Exit.void).pipe(Effect.forkScoped);
    yield* TestClock.adjust(0);
    const next = yield* open({ ...start, rejoinOf: dropped.call.callId });
    yield* next.until("ready");
    yield* TestClock.adjust(0);
    const holding = held.sessions;
    yield* Deferred.succeed(unwound, undefined);
    yield* Deferred.await(ear.closed);
    yield* TestClock.adjust("1 hour");
    expect([holding, held.sessions]).toEqual([2, 1]);
    expect(yield* sessions.isLive(providerSessions[0]!.id)).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect("speaks the reply after all when its presentation was replaced before it was heard", () =>
  Effect.gen(function* () {
    const { awaitRunEnd, hearing, hears, open, turns } = yield* makeHarness;
    const client = yield* open();
    yield* hears(yield* Queue.take(hearing), "Walk me through it.");
    const turn = yield* Queue.take(turns);
    const answers = turn.input.runId;
    yield* client.call
      .present((say) => say("Step one.").pipe(Effect.asVoid), { answers })
      .pipe(Effect.forkScoped);
    yield* client.until("reply-audio-finished 1");
    yield* turn.write("final", "That is the plan.", { done: true });
    yield* turn.end("completed");
    yield* awaitRunEnd(turn);
    expect(yield* client.call.present(() => Effect.void, { answers })).toBe("finished");
    expect(yield* client.until("audio That is the plan.")).toContain("reply-interrupted 1");
  }).pipe(Effect.scoped),
);

it.effect.each(["a reply", "a presentation"] as const)(
  "says once that a turn failed, also when the user had interrupted %s",
  (what) =>
    Effect.gen(function* () {
      const { hearing, hears, open, turns } = yield* makeHarness;
      const client = yield* open();
      yield* hears(yield* Queue.take(hearing), "Walk me through it.");
      const turn = yield* Queue.take(turns);
      if (what === "a reply") yield* turn.write("intro", "Step one. Step tw");
      else
        yield* client.call
          .present((say) => say("Step one.").pipe(Effect.asVoid), { answers: turn.input.runId })
          .pipe(Effect.forkScoped);
      yield* client.until("audio Step one.");
      yield* client.interrupt(1);
      yield* turn.write("final", "That is the plan.", { done: true });
      yield* turn.end("failed");
      const notice =
        "Sorry, that request failed. The details are in the thread. You can ask again.";
      const got = yield* client.until(`audio ${notice}`);
      expect(got.join("\n")).not.toContain("That is the plan.");
      expect(got.filter((line) => line.startsWith("error"))).toEqual([`error ${notice}`]);
    }).pipe(Effect.scoped),
);

it.effect.each(["events", "requests"] as const)(
  "ends a call that leaves too many %s waiting",
  (what) =>
    Effect.gen(function* () {
      const { hearing, script, service, voice, voices } = yield* makeHarness;
      const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
        Scope.close(scope, Exit.void),
      );
      const call = yield* voice.openStreaming(start).pipe(Scope.provide(scope));
      const ear = yield* Queue.take(hearing);
      script.send = Effect.never;
      yield* Queue.offerAll(
        ear.events,
        Array.from({ length: what === "events" ? 1_001 : 101 }, () => ({
          type: "committed" as const,
          text: what === "events" ? "[cough]" : "And then?",
        })),
      );
      // The call closes although a request is still being sent.
      yield* TestClock.adjust("5 seconds");
      yield* Deferred.await(ear.closed);
      const last = yield* Stream.runLast(call.frames);
      expect(Option.getOrThrow(last)).toMatchObject({ type: "closed", error: expect.any(String) });
      yield* Deferred.await((yield* Queue.take(voices)).closed);
      expect(Option.isNone(yield* service.find(threadId))).toBe(true);
    }).pipe(Effect.scoped),
);

/** A thread whose agent has done something, but not for a while, so that its session is closed. */
const makeRestedThread = Effect.fnUntraced(function* (
  provider: "codex" | "claude",
  finish: (turn: ModelTurn) => Effect.Effect<unknown> = (turn) => turn.end("completed"),
) {
  const harness = yield* makeHarness;
  const { awaitRunEnd, hearing, hears, open, provided, providing, turns } = harness;
  const command = {
    ...start,
    runConfig: { ...start.runConfig, modelSelection: selection(provider) },
  };
  const first = yield* open(command);
  yield* hears(yield* Queue.take(hearing), "Look at the log.");
  const turn = yield* Queue.take(turns);
  yield* finish(turn);
  yield* awaitRunEnd(turn);
  yield* first.call.handle({ type: "stop" });
  yield* TestClock.adjust("1 hour");
  yield* Queue.take(providing.closed);
  provided.opened.length = provided.loaded.length = 0;
  yield* Queue.clear(providing.opening);
  yield* Queue.clear(providing.loading);
  return { ...harness, command };
});

it.effect.each(["codex", "claude"] as const)(
  "has a %s session and its conversation ready before the first request",
  (provider) =>
    Effect.gen(function* () {
      const { command, hearing, hears, open, provided, providing, turns } =
        yield* makeRestedThread(provider);
      yield* open(command);
      yield* Queue.take(providing.loading);
      yield* TestClock.adjust("1 hour");
      yield* hears(yield* Queue.take(hearing), "And now?");
      const { input } = yield* Queue.take(turns);
      expect(input.message.text).toContain("And now?");
      expect(provided).toEqual({ opened: ["approval-required"], loaded: [threadId] });
      const { agentFeedback, appThread, providerTurnOrdinal } = input;
      expect(providing.suggestions).toEqual([true, true]);
      expect(providing.ahead).toMatchObject({ agentFeedback, providerTurnOrdinal });
      expect(providing.ahead?.appThread.title).toBe(appThread.title);
    }).pipe(Effect.scoped),
);

it.effect("waits for a session that is still being opened, and opens no other", () =>
  Effect.gen(function* () {
    const { command, hearing, hears, open, provided, providing, script, turns } =
      yield* makeRestedThread("claude");
    const opened = yield* Deferred.make<void>();
    script.openSession = Deferred.await(opened);
    yield* open(command);
    yield* Queue.take(providing.opening);
    yield* hears(yield* Queue.take(hearing), "And now?");
    yield* TestClock.adjust("1 second");
    expect(Queue.sizeUnsafe(turns)).toBe(0);
    yield* Deferred.succeed(opened, undefined);
    yield* Queue.take(turns);
    expect(provided).toEqual({ opened: ["approval-required"], loaded: [threadId] });
  }).pipe(Effect.scoped),
);

it.effect.each(["opens", "is open"] as const)(
  "runs the first request with permissions picked while its session %s",
  (when) =>
    Effect.gen(function* () {
      const { command, hearing, hears, open, orchestrator, provided, providing, script, turns } =
        yield* makeRestedThread("claude");
      yield* setRuntimeMode(orchestrator, "full-access");
      const opened = yield* Deferred.make<void>();
      if (when === "opens") script.openSession = Deferred.await(opened);
      yield* open({ ...start, runConfig: { ...command.runConfig, runtimeMode: "full-access" } });
      yield* Queue.take(when === "opens" ? providing.opening : providing.loading);
      yield* setRuntimeMode(orchestrator, "approval-required");
      yield* hears(yield* Queue.take(hearing), "And now?");
      yield* Deferred.succeed(opened, undefined);
      const { input } = yield* Queue.take(turns);
      expect(input.runtimePolicy.runtimeMode).toBe("approval-required");
      expect(provided.opened).toEqual(["full-access", "approval-required"]);
    }).pipe(Effect.scoped),
);

it.effect.each(["openSession", "loadThread"] as const)(
  "says nothing when it could not prepare the thread (%s)",
  (step) =>
    Effect.gen(function* () {
      const { command, hearing, hears, open, providing, script, turns } =
        yield* makeRestedThread("claude");
      script[step] = Effect.suspend(() => {
        script[step] = Effect.void;
        return Effect.die("The provider is gone.");
      });
      const client = yield* open(command);
      yield* Queue.take(step === "openSession" ? providing.opening : providing.loading);
      yield* hears(yield* Queue.take(hearing), "And now?");
      const turn = yield* Queue.take(turns);
      yield* turn.write("a", "All is well.", { done: true });
      expect(yield* client.until("audio All is well.")).toEqual([
        "ready",
        "transcript-final And now?",
        "reply-started 1",
        "reply-text 1 All is well.",
        "audio All is well.",
      ]);
    }).pipe(Effect.scoped),
);

it.effect.each(["was ready", "still opened"] as const)(
  "ends a session that %s when nobody asked anything",
  (state) =>
    Effect.gen(function* () {
      const { command, open, provided, providing, script } = yield* makeRestedThread("claude");
      const opened = yield* Deferred.make<void>();
      if (state === "still opened") script.openSession = Deferred.await(opened);
      const client = yield* open(command);
      yield* Queue.take(state === "was ready" ? providing.loading : providing.opening);
      yield* client.call.handle({ type: "stop" });
      yield* client.ended;
      yield* Deferred.succeed(opened, undefined);
      yield* Queue.take(providing.closed);
      expect(provided.opened).toHaveLength(1);
    }).pipe(Effect.scoped),
);

it.effect.each(["was stopped", "works towards a goal"] as const)(
  "leaves alone an agent that %s",
  (state) =>
    Effect.gen(function* () {
      const { command, hearing, hears, open, provided, script, turns } = yield* makeRestedThread(
        "claude",
        (turn) =>
          state === "was stopped"
            ? turn.end("interrupted")
            : turn
                .emit({
                  type: "provider_thread.updated",
                  driver: turn.input.providerThread.driver,
                  providerThread: {
                    ...turn.input.providerThread,
                    goal: { objective: "Ship it.", status: "active" },
                  },
                })
                .pipe(Effect.andThen(turn.end("completed"))),
      );
      let before: number | undefined;
      script.send = Effect.sync(() => {
        before = provided.opened.length;
      });
      const client = yield* open(command);
      yield* client.until("ready");
      yield* hears(yield* Queue.take(hearing), "And now?");
      yield* Queue.take(turns);
      expect(before).toBe(0);
    }).pipe(Effect.scoped),
);

it.effect.each([
  {
    how: "with other options",
    callsOn: { ...selection("codex"), options: [{ id: "effort", value: "low" }] },
  },
  { how: "on another provider", callsOn: selection("claude") },
  { how: "after a move", callsOn: selection("claude"), moves: true },
])("opens one session for a thread that calls run $how", ({ callsOn, moves = false }) =>
  Effect.gen(function* () {
    const { command, hearing, hears, open, orchestrator, provided, script, settings, turns } =
      yield* makeRestedThread("codex");
    const runsOn = Effect.map(
      orchestrator.getThreadProjection(threadId),
      ({ thread }) => thread.modelSelection,
    );
    yield* settings.updateSettings({ liveVoiceAgentModelSelection: callsOn });
    // A call that never works leaves the thread alone.
    script.refuseHearing = true;
    yield* (yield* open(command)).ended;
    expect(yield* runsOn).toEqual(selection("codex"));
    script.refuseHearing = false;

    const startsOn = moves ? otherThreadId : threadId;
    const client = yield* open({ ...command, threadId: startsOn }, true);
    const ear = yield* Queue.take(hearing);
    yield* client.until(`model-pick ${startsOn} ${callsOn.model}`);
    if (moves) {
      yield* hears(ear, "Switch to the voice call thread.");
      yield* client.until("audio You're now on Voice call.");
    }
    expect(yield* runsOn).toEqual(moves ? selection("codex") : callsOn);
    yield* hears(ear, "And now?");
    const { input } = yield* Queue.take(turns);
    expect(input.modelSelection).toEqual(callsOn);
    expect(provided.opened).toHaveLength(1);
    // Another provider is told what the thread was about.
    expect(JSON.stringify(input).includes("Look at the log.")).toBe(
      callsOn.instanceId !== selection("codex").instanceId,
    );
    yield* client.call.handle({ type: "stop" });
    yield* client.ended;
    expect(yield* runsOn).toEqual(callsOn);
  }).pipe(Effect.scoped),
);

it.effect("prepares the thread that a call moves to, but none that never had an agent", () =>
  Effect.gen(function* () {
    const { command, hearing, hears, open, provided, providing } =
      yield* makeRestedThread("claude");
    yield* open({ ...command, threadId: otherThreadId });
    yield* hears(yield* Queue.take(hearing), "Switch to the voice call thread.");
    yield* Queue.take(providing.loading);
    expect(provided).toEqual({ opened: ["approval-required"], loaded: [threadId] });
  }).pipe(Effect.scoped),
);
