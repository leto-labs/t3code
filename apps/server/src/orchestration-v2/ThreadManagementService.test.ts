import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  RunId,
  OrchestrationV2Command,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderSessionId,
  RuntimeRequestId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A real repository holds the review checkout.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Inspects the read-only checkout on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Builds paths inside the temporary repository.
import * as NodePath from "node:path";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ReviewVerdictTokens from "../managedLaunch/ReviewVerdictTokenStore.ts";
import * as ReviewWorktree from "../managedLaunch/ReviewWorktree.ts";
import { ManagedLaunchCreation } from "../managedLaunch/threadStamp.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  ThreadWorktreeRestore,
  WorktreeRecreateError,
} from "../workspace/restoreMissingWorktree.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { planProjectCommand } from "./ProjectCommands.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const driver = ProviderDriverKind.make("codex");
const codexInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };

const makeStubAdapter = (
  instanceId: ProviderInstanceId,
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("ThreadManagementService test does not execute provider turns"),
});

const makeLayer = (options?: {
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly worktreeRestore?: Layer.Layer<ThreadWorktreeRestore>;
  readonly agentScope?: Layer.Layer<never>;
  readonly runEffectWorker?: boolean;
  readonly onRuntimeRequestWait?: Effect.Effect<void>;
}) => {
  const layerDb = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest(options?.settings);
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-management-test" },
    ProviderAdapterRegistry.layerFromAdapters(
      options?.adapters ?? [makeStubAdapter(codexInstanceId)],
    ),
    {
      databaseLayer: layerDb,
      runEffectWorker: options?.runEffectWorker ?? false,
      ...(options?.settings === undefined ? {} : { settings: options.settings }),
    },
  );
  const onRuntimeRequestWait = options?.onRuntimeRequestWait;
  const layerWaits =
    onRuntimeRequestWait === undefined
      ? layerCore
      : Layer.effect(
          Orchestrator.OrchestratorV2,
          Effect.map(Orchestrator.OrchestratorV2, (orchestrator) => ({
            ...orchestrator,
            streamStoredEventsFrom: (input) => {
              const events = orchestrator.streamStoredEventsFrom(input);
              return input?.eventType === "runtime-request.updated"
                ? Stream.concat(Stream.fromEffect(onRuntimeRequestWait).pipe(Stream.drain), events)
                : events;
            },
          })),
        ).pipe(Layer.provideMerge(layerCore));
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
  const layerMgmt = Layer.fresh(ThreadManagementService.layerWithLegacyImporter).pipe(
    Layer.provide(
      options?.worktreeRestore === undefined
        ? Layer.mergeAll(layerWaits, layerReceipts, layerSettings)
        : Layer.mergeAll(
            layerWaits,
            layerReceipts,
            layerSettings,
            LegacyV1ThreadImporter.layer.pipe(Layer.provide(Layer.mergeAll(layerCore, layerDb))),
            options.worktreeRestore,
          ),
    ),
  );
  const base = Layer.mergeAll(layerWaits, layerReceipts, layerSettings, layerMgmt).pipe(
    Layer.provideMerge(NodeCrypto.layer),
  );
  return options?.agentScope === undefined ? base : base.pipe(Layer.provide(options.agentScope));
};

const decodeCommand = Schema.decodeUnknownSync(OrchestrationV2Command);

it("stamps authoritative provenance on commands that create threads or messages", () => {
  const command: OrchestrationV2Command = {
    type: "thread.create",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("command:thread-management:create"),
    threadId: ThreadId.make("thread:thread-management:create"),
    projectId: ProjectId.make("project:thread-management"),
    title: "Thread management",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    reviewPullRequest: {
      host: "github.com",
      repository: "acme/app",
      number: 42,
      url: "https://github.com/acme/app/pull/42",
    },
    linkOrigin: { sessionId: "forged", label: "Somewhere else" },
    delegatedFrom: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      threadId: ThreadId.make("thread:elsewhere"),
      title: "Somewhere else",
    },
    initialMessage: {
      messageId: MessageId.make("message:thread-management:forged"),
      text: "Forged",
      attachments: [],
    },
    workflowRun: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      runId: "run-1",
      workflow: "fix",
      step: "write",
    },
  };

  const fromClient = decodeCommand({
    ...command,
    launchedBy: { threadId: "thread:forged-launcher" },
  });
  const stamped = ThreadManagementService.withCreationProvenance(fromClient, {
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).toMatchObject({ createdBy: "user", creationSource: "web" });
  expect(stamped).not.toHaveProperty("reviewPullRequest");
  expect(stamped).not.toHaveProperty("launchedBy");
  expect(stamped).not.toHaveProperty("linkOrigin");
  expect(stamped).not.toHaveProperty("delegatedFrom");
  expect(stamped).not.toHaveProperty("initialMessage");
  expect(stamped).not.toHaveProperty("workflowRun");

  const message = ThreadManagementService.withCreationProvenance(
    {
      type: "message.dispatch",
      commandId: command.commandId,
      threadId: command.threadId,
      messageId: MessageId.make("message:thread-management:tagged"),
      text: "Send work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "mcp",
      origin: "mcp_send",
      clientTag: "mobile-tag",
    },
    { createdBy: "user", creationSource: "mobile" },
  );
  expect(message).toMatchObject({
    createdBy: "user",
    creationSource: "mobile",
    origin: "human_mobile",
    clientTag: "mobile-tag",
  });
});

it("strips server-owned bead metadata from a client delegation request", () => {
  const stamped = ThreadManagementService.withCreationProvenance(
    {
      type: "delegated_task.request",
      commandId: CommandId.make("command:forged-delegation"),
      parentThreadId: ThreadId.make("thread:parent"),
      parentRunId: RunId.make("run:parent"),
      parentNodeId: NodeId.make("node:parent"),
      task: "Delegate",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
      beadId: "forged",
      dispatchRequestId: "forged",
      delegatedBaseRef: "forged",
    },
    { createdBy: "user", creationSource: "web" },
  );
  expect(stamped).toMatchObject({
    type: "delegated_task.request",
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).not.toHaveProperty("beadId");
  expect(stamped).not.toHaveProperty("dispatchRequestId");
  expect(stamped).not.toHaveProperty("delegatedBaseRef");
});

it.effect(
  "refuses continuation dispatch on a project-disabled instance but allows replaying an accepted command",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const layer = makeLayer({
      adapters: [makeStubAdapter(instanceId)],
      settings: {
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      },
    });

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:chokepoint:create"),
        threadId,
        projectId,
        title: "Chokepoint",
        modelSelection: { instanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const error = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:chokepoint:disabled"),
          threadId,
          messageId: MessageId.make("message:chokepoint:disabled"),
          text: "Background task completed.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
      );
      expect(error).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(error).toMatchObject({ projectId, instanceId });
      expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(0);

      const replayCommandId = CommandId.make("command:chokepoint:replay");
      yield* receipts.insertIfAbsent({
        commandId: replayCommandId,
        threadId,
        commandType: "message.dispatch",
        acceptedAt: yield* DateTime.now,
        resultSequence: 1,
        status: "accepted",
        error: null,
      });

      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: replayCommandId,
        threadId,
        messageId: MessageId.make("message:chokepoint:replay"),
        text: "Replay accepted.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([
  { label: "fails a send that starts a turn", running: false },
  { label: "still steers a running turn", running: true },
  { label: "fails a fresh send while a turn runs", running: true, freshContext: true },
  {
    label: "fails an output-schema send while a turn runs",
    running: true,
    outputSchema: { type: "object" },
  },
])(
  "sendToThread with an unrecoverable missing worktree $label",
  ({ running, freshContext, outputSchema }) => {
    const projectId = ProjectId.make(`project:worktree-gone:${running}`);
    const threadId = ThreadId.make(`thread:worktree-gone:${running}`);
    const layer = makeLayer({
      worktreeRestore: Layer.succeed(ThreadWorktreeRestore, {
        markSetupPending: () => Effect.void,
        pendingSetup: () => Effect.undefined,
        setupDone: () => Effect.void,
        runSetupOnce: (_worktreePath, setup) => setup,
        restoreLeased: () => Effect.void,
        restore: () =>
          Effect.fail(
            new WorktreeRecreateError({
              worktreePath: "/worktrees/gone",
              branch: "t3/gone",
              cause: new Error("branch_checked_out_in_worktree"),
            }),
          ),
      }),
    });

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId,
        title: "Missing worktree",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "t3/gone",
        worktreePath: "/worktrees/gone",
        createdBy: "user",
        creationSource: "web",
      });

      if (running) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:first`),
          threadId,
          messageId: MessageId.make(`${threadId}:first`),
          text: "Running turn",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const run = projection.runs[0]!;
        const now = yield* DateTime.now;
        const providerThreadId = run.providerThreadId ?? ProviderThreadId.make(`${threadId}:pt`);
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:run-running`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "running", startedAt: now },
            },
            {
              id: EventId.make(`${threadId}:turn-running`),
              type: "provider-turn.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: {
                id: ProviderTurnId.make(`${threadId}:turn`),
                providerThreadId,
                nodeId: run.rootNodeId!,
                runAttemptId: run.activeAttemptId,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
      }

      const result = yield* Effect.result(
        threads.sendToThread({
          projectId,
          threadId,
          commandId: CommandId.make(`${threadId}:send`),
          messageId: MessageId.make(`${threadId}:send`),
          text: "Reply with ok.",
          attachments: [],
          mode: "auto",
          ...(freshContext === undefined ? {} : { freshContext }),
          ...(outputSchema === undefined ? {} : { outputSchema }),
          createdBy: "agent",
          creationSource: "mcp",
        }),
      );

      if (running && freshContext === undefined && outputSchema === undefined) {
        expect(result._tag).toBe("Success");
      } else {
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure._tag).toBe("ThreadManagementWorktreeRestoreError");
        }
      }
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "waitForThread waits past an ended run for delegated work, not for an independent queued message",
  () => {
    const projectId = ProjectId.make("project:thread-management:wait");
    const parentId = ThreadId.make("thread:thread-management:wait-parent");
    const layer = makeLayer();

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const now = yield* DateTime.now;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("wait:parent:create"),
        threadId: parentId,
        projectId,
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wait:parent:first"),
        threadId: parentId,
        messageId: MessageId.make("wait:parent:first"),
        text: "Delegate work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wait:parent:queued"),
        threadId: parentId,
        messageId: MessageId.make("wait:parent:queued"),
        text: "Independent queued send",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const firstRun = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;

      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("wait:delegate"),
        parentThreadId: parentId,
        parentRunId: firstRun.id,
        parentNodeId: firstRun.rootNodeId!,
        task: "Do child work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const parentAfterDelegate = yield* orchestrator.getThreadProjection(parentId);
      const subagent = parentAfterDelegate.subagents[0]!;
      const childId = subagent.childThreadId!;

      // Parent's first run completes while its delegated child is still running.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("wait:parent:run1-complete"),
            type: "run.updated",
            threadId: parentId,
            runId: firstRun.id,
            occurredAt: now,
            payload: { ...firstRun, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });

      // Waiting with untilDelegatedWorkSettled stays open while the child is still running.
      const waiter = yield* threads
        .waitForThread({
          projectId,
          threadId: parentId,
          runId: firstRun.id,
          untilDelegatedWorkSettled: true,
          timeoutMs: 60_000,
        })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("50 millis");
      expect(waiter.pollUnsafe()).toBeUndefined();

      // Completing the delegated child (without finishing the unrelated queued run) resolves the wait.
      const childRun = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("wait:child:complete"),
            type: "run.updated",
            threadId: childId,
            runId: childRun.id,
            occurredAt: now,
            payload: { ...childRun, status: "completed", completedAt: now },
          },
          {
            id: EventId.make("wait:task:complete"),
            type: "subagent.updated",
            threadId: parentId,
            runId: firstRun.id,
            occurredAt: now,
            payload: {
              ...subagent,
              status: "completed",
              result: "Done",
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("wait:task:dispose"),
        parentThreadId: parentId,
        taskId: subagent.id,
      });

      const waited = yield* Fiber.join(waiter);
      expect(waited.run?.id).toBe(firstRun.id);
      expect(waited.run?.status).toBe("completed");
    }).pipe(Effect.provide(layer));
  },
);

it.effect("a pending approval and its withdrawal wake an established thread wait", () =>
  Effect.gen(function* () {
    const waiting = yield* Queue.unbounded<void>();
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const projectId = ProjectId.make("project:approval-wait");
      const threadId = ThreadId.make("thread:approval-wait");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("approval-wait:create"),
        threadId,
        projectId,
        title: "Approval wait",
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("approval-wait:message"),
        threadId,
        messageId: MessageId.make("approval-wait:message"),
        text: "Wait for approval",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
      });
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const request = {
        id: RuntimeRequestId.make("request:approval-wait"),
        nodeId: run.rootNodeId!,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "command",
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId: ProviderSessionId.make("session:approval-wait"),
        },
        createdAt: now,
        resolvedAt: null,
      } as const;
      const approval = { id: request.id, blocking: true, kind: request.kind };
      const wait = {
        projectId,
        threadId,
        runId: run.id,
        timeoutMs: 45_000,
      };
      const arrival = yield* threads
        .waitForThread({ ...wait, knownPendingQuestions: [] })
        .pipe(Effect.forkChild);
      yield* Queue.take(waiting);
      const event = {
        id: EventId.make("approval-wait:pending"),
        type: "runtime-request.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: request,
      } as const;
      yield* eventSink.write({ events: [event] });
      expect(yield* Fiber.join(arrival)).toMatchObject({
        timedOut: false,
        pendingQuestions: [approval],
      });

      const withdrawal = yield* threads
        .waitForThread({ ...wait, knownPendingQuestions: [approval] })
        .pipe(Effect.forkChild);
      yield* Queue.take(waiting);
      yield* eventSink.write({
        events: [
          {
            ...event,
            id: EventId.make("approval-wait:withdrawn"),
            payload: { ...request, status: "cancelled", resolvedAt: now },
          },
        ],
      });
      expect(yield* Fiber.join(withdrawal)).toMatchObject({
        timedOut: false,
        pendingQuestions: [],
      });
    }).pipe(Effect.provide(makeLayer({ onRuntimeRequestWait: Queue.offer(waiting, undefined) })));
  }),
);

it.effect("forceStopThread refuses once a newer run has started without killing anything", () => {
  const projectId = ProjectId.make("project:thread-management:force-stop");
  const threadId = ThreadId.make("thread:thread-management:force-stop");
  let killed = false;
  const layer = makeLayer({
    agentScope: Layer.succeed(AgentScope, {
      ...AgentScope.defaultValue(),
      kill: () => Effect.sync(() => (killed = true)),
    }),
  });

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const now = yield* DateTime.now;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("force-stop:create"),
      threadId,
      projectId,
      title: "Force stop",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("force-stop:run1"),
      threadId,
      messageId: MessageId.make("force-stop:run1"),
      text: "First run",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("force-stop:run1-done"),
          type: "run.updated",
          threadId,
          runId: run1.id,
          occurredAt: now,
          payload: { ...run1, status: "completed", completedAt: now },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("force-stop:run2"),
      threadId,
      messageId: MessageId.make("force-stop:run2"),
      text: "Newer run",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

    const error = yield* Effect.flip(threads.forceStopThread({ threadId, runId: run1.id }));
    expect(error.reason).toBe("superseded");
    expect(killed).toBe(false);
  }).pipe(Effect.provide(layer));
});

it.effect("item, timeline and transcript reads carry a running command's live output", () => {
  const projectId = ProjectId.make("project:thread-management:live-output");
  const threadId = ThreadId.make("thread:thread-management:live-output");
  const itemId = TurnItemId.make("item:thread-management:live-output");
  const layer = makeLayer();

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const hub = yield* CommandOutputHub.CommandOutputHub;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const now = yield* DateTime.now;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      title: "Live output",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });

    const command: OrchestrationV2TurnItem = {
      id: itemId,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "command_execution",
      input: "serve",
      output: "starting\n",
    };
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`${threadId}:item`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: command,
        },
      ],
    });
    yield* hub.append({ threadId, itemId, chunk: "starting\nready\n" });

    const outputOf = (item: OrchestrationV2TurnItem | null | undefined) =>
      item?.type === "command_execution" ? item.output : undefined;
    expect(outputOf((yield* threads.getTurnItem({ threadId, itemId })).item)).toBe(
      "starting\nready\n",
    );
    const page = yield* threads.getTimelinePage(threadId, { view: "activity", limit: 10 });
    expect(outputOf(page.items[0]?.item)).toBe("starting\nready\n");
    const transcript = yield* threads.getThreadTranscript(threadId);
    expect(outputOf(transcript.items[0]?.item)).toBe("starting\nready\n");
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:live-output")),
    }),
  );
});

const reviewGit = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-C", cwd, "-c", "user.name=Review", "-c", "user.email=review@example.test", ...args],
    { encoding: "utf8" },
  ).trim();

/** A repository with review checkouts, and review threads stamped as a managed launch makes them. */
const reviewFixture = Effect.fn("ThreadManagementServiceTest.reviewFixture")(function* (
  projectId: ProjectId,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const directory = yield* Effect.acquireRelease(
    Effect.promise(async () =>
      NodeFSP.realpath(
        await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "review-thread-delete-")),
      ),
    ),
    (path) =>
      ReviewWorktree.makeTreeWritable(path).pipe(
        Effect.ignore,
        Effect.andThen(Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true }))),
      ),
  );
  const repo = NodePath.join(directory, "repo");
  const head = yield* Effect.promise(async () => {
    await NodeFSP.mkdir(repo);
    reviewGit(repo, "init", "-q", "-b", "main");
    await NodeFSP.writeFile(NodePath.join(repo, "README.md"), "# Review\n");
    reviewGit(repo, "add", ".");
    reviewGit(repo, "-c", "commit.gpgSign=false", "commit", "-q", "-m", "base");
    return reviewGit(repo, "rev-parse", "HEAD");
  });
  const checkout = (reviewId: string) =>
    ReviewWorktree.createDetachedReviewWorktree({
      repoRoot: repo,
      commitSha: head,
      worktreesRoot: NodePath.join(directory, "worktrees"),
      projectSlug: projectId,
      reviewId,
    }).pipe(Effect.map(({ worktreePath }) => worktreePath));
  const createReview = (threadId: ThreadId, worktreePath: string) =>
    orchestrator
      .dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId,
        title: "Review",
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath,
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.provideService(ManagedLaunchCreation, {
          threadId,
          stamp: {
            launchPath: "daemon",
            launchKind: "review",
            beadId: `bead-${threadId}`,
            dispatchRequestId: `dispatch-${threadId}`,
            projectId,
            review: {
              executionProfile: "read_only",
              handoffCommit: head,
              handoffRev: 1,
              reviewDepth: "light",
              comparisonBaseSha: head,
              packetDigest: `sha256:${"0".repeat(64)}`,
              verdictDeadline: "2099-01-01T00:00:00Z",
              worktreePath,
            },
          },
        }),
      );
  const registered = (worktreePath: string) =>
    reviewGit(repo, "worktree", "list", "--porcelain").includes(worktreePath);
  return { repo, head, checkout, createReview, registered };
});

const removed = (path: string) =>
  Effect.promise(() => expect(NodeFSP.stat(path)).rejects.toHaveProperty("code", "ENOENT"));

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "deleting a review thread revokes its verdict token and removes its checkout once unused",
  () => {
    const projectId = ProjectId.make("project:thread-management:review-delete");
    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const tokens = yield* ReviewVerdictTokens.ReviewVerdictTokenStore;
      const { checkout, createReview, registered } = yield* reviewFixture(projectId);
      const worktreePath = yield* checkout("review");
      expect((yield* Effect.promise(() => NodeFSP.stat(worktreePath))).mode & 0o222).toBe(0);

      const deleteThread = (threadId: ThreadId) =>
        threads.dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`${threadId}:delete`),
          threadId,
        });
      const first = ThreadId.make("thread:thread-management:review-first");
      const second = ThreadId.make("thread:thread-management:review-second");
      for (const threadId of [first, second]) {
        yield* createReview(threadId, worktreePath);
        yield* tokens.store({
          threadId,
          dispatchRequestId: `dispatch-${threadId}`,
          verdictToken: `token-${threadId}`,
        });
      }

      yield* deleteThread(first);
      expect(yield* tokens.getByThread(first)).toBeUndefined();
      expect(yield* tokens.getByThread(second)).toBeDefined();
      expect(registered(worktreePath), "a live thread still uses the checkout").toBe(true);

      yield* deleteThread(second);
      expect(yield* tokens.getByThread(second)).toBeUndefined();
      yield* removed(worktreePath);
      expect(registered(worktreePath)).toBe(false);
    }).pipe(Effect.provide(makeLayer().pipe(Layer.provideMerge(ReviewVerdictTokens.layer))));
  },
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "a review kept by onlyIfUnused keeps its token, and a moved review never removes where it moved",
  () => {
    const projectId = ProjectId.make("project:thread-management:review-moved");
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const tokens = yield* ReviewVerdictTokens.ReviewVerdictTokenStore;
      const { repo, checkout, createReview, registered } = yield* reviewFixture(projectId);
      const createdAt = yield* DateTime.now;
      const created = planProjectCommand({
        command: {
          type: "project.create",
          commandId: CommandId.make("review-moved:project"),
          projectId,
          title: "Review",
          workspaceRoot: repo,
        },
        state: { project: undefined, workspaceOwner: undefined },
        eventId: EventId.make("review-moved:project-created"),
        now: createdAt,
      });
      if (!Result.isSuccess(created)) return expect.fail("Expected the project to be planned");
      yield* eventSink.commitProjectCommand({
        commandId: CommandId.make("review-moved:project"),
        projectId,
        commandType: "project.create",
        acceptedAt: createdAt,
        event: created.success,
      });
      const own = yield* checkout("moved");
      // Detached at the same pin with a review name: only the recorded path tells them apart.
      const unrelated = yield* checkout("unrelated");
      const threadId = ThreadId.make("thread:thread-management:review-moved");
      yield* createReview(threadId, own);
      yield* tokens.store({ threadId, dispatchRequestId: "dispatch-moved", verdictToken: "token" });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("review-moved:message"),
        threadId,
        messageId: MessageId.make("review-moved:message"),
        text: "Review this.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
      });

      yield* threads.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("review-moved:delete-if-unused"),
        threadId,
        onlyIfUnused: true,
      });
      const kept = yield* orchestrator.getThreadRecords(threadId, []);
      expect(kept.thread.deletedAt).toBeNull();
      expect(yield* tokens.getByThread(threadId)).toBeDefined();
      expect(registered(own)).toBe(true);

      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("review-moved:run-done"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "thread.workspace.move",
        commandId: CommandId.make("review-moved:move"),
        threadId,
        projectId,
        worktreePath: unrelated,
        expectedProjectId: projectId,
        expectedWorktreePath: own,
      });
      yield* threads.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("review-moved:delete"),
        threadId,
      });
      expect(yield* tokens.getByThread(threadId)).toBeUndefined();
      expect(registered(unrelated)).toBe(true);
      expect(yield* Effect.promise(() => NodeFSP.readdir(unrelated))).toContain("README.md");
      yield* removed(own);
      expect(registered(own)).toBe(false);
    }).pipe(Effect.provide(makeLayer().pipe(Layer.provideMerge(ReviewVerdictTokens.layer))));
  },
);
