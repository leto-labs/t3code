import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { planProjectCommand } from "./ProjectCommands.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
);

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const source: OrchestrationV2AppThread = {
      id: sourceId,
      projectId: ProjectId.make("project"),
      title: "Source",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: sourceId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

it.effect("skips a project command's pre-commit write when a thread command owns its id", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const commandId = CommandId.make("shared-command");
    yield* sink.commitRejectedCommand({
      commandId,
      threadId: ThreadId.make("thread"),
      commandType: "thread.archive",
      rejectedAt: now,
      error: "rejected",
    });
    const projectId = ProjectId.make("project");
    const planned = planProjectCommand({
      command: { type: "project.create", commandId, projectId, title: "P", workspaceRoot: "/p" },
      state: { project: undefined, workspaceOwner: undefined },
      eventId: EventId.make("project-created"),
      now,
    });
    assert.isTrue(Result.isSuccess(planned));
    if (!Result.isSuccess(planned)) return;
    let wrote = false;
    yield* sink
      .commitProjectCommand({
        commandId,
        projectId,
        commandType: "project.create",
        acceptedAt: now,
        event: planned.success,
        beforeCommit: Effect.sync(() => {
          wrote = true;
        }),
      })
      .pipe(Effect.flip);
    assert.isFalse(wrote);
  }).pipe(Effect.provide(layer)),
);

it.effect("drops a turn-end cancellation of a question answered after the terminal read it", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("question-race");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const providerTurnId = ProviderTurnId.make("provider-turn:question-race");
    const providerThreadId = ProviderThreadId.make("provider-thread:question-race");
    const nodeId = NodeId.make("node:question-race");
    const request: OrchestrationV2RuntimeRequest = {
      id: RuntimeRequestId.make("request:question-race"),
      nodeId,
      providerTurnId,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: ProviderSessionId.make("provider-session:question-race"),
      },
      createdAt: now,
      resolvedAt: null,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId,
      runId: null,
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "user_input_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      runtimeRequestId: request.id,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const item: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item:question-race"),
      threadId,
      runId: null,
      nodeId,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting",
      title: "Which option?",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "user_input_request",
      requestId: request.id,
      questions: [],
    };
    let eventSeq = 0;
    const events = (
      payloads: ReadonlyArray<
        | {
            readonly type: "runtime-request.updated";
            readonly payload: OrchestrationV2RuntimeRequest;
          }
        | { readonly type: "node.updated"; readonly payload: OrchestrationV2ExecutionNode }
        | { readonly type: "turn-item.updated"; readonly payload: OrchestrationV2TurnItem }
      >,
    ): Array<OrchestrationV2DomainEvent> =>
      payloads.map((entry) => ({
        ...entry,
        id: EventId.make(`question-race:${++eventSeq}`),
        threadId,
        occurredAt: now,
      }));
    const question = (status: {
      readonly request: OrchestrationV2RuntimeRequest["status"];
      readonly node: OrchestrationV2ExecutionNode["status"];
      readonly item: OrchestrationV2TurnItem["status"];
    }) =>
      events([
        {
          type: "runtime-request.updated",
          payload: {
            ...request,
            status: status.request,
            resolvedAt: status.request === "pending" ? null : now,
          },
        },
        {
          type: "node.updated",
          payload: {
            ...node,
            status: status.node,
            completedAt: status.node === "waiting" ? null : now,
          },
        },
        {
          type: "turn-item.updated",
          payload: {
            ...item,
            status: status.item,
            completedAt: status.item === "waiting" ? null : now,
          },
        },
      ]);
    const thread: OrchestrationV2AppThread = {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Question race",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("question-race:thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: thread,
        },
        ...question({ request: "pending", node: "waiting", item: "waiting" }),
      ],
    });
    // The turn's terminal read the question as pending, then the user's answer committed first.
    const staleCancellation = question({
      request: "cancelled",
      node: "cancelled",
      item: "cancelled",
    });
    yield* sink.write({
      events: question({ request: "resolved", node: "completed", item: "completed" }),
    });
    const stored = yield* sink.write({
      guardPendingUserInputCancellations: true,
      events: staleCancellation,
    });
    assert.deepEqual(stored, []);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.equal(
      projection.runtimeRequests.find((entry) => entry.id === request.id)?.status,
      "resolved",
    );
    assert.equal(projection.nodes.find((entry) => entry.id === nodeId)?.status, "completed");
    assert.equal(projection.turnItems.find((entry) => entry.id === item.id)?.status, "completed");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "normalizes monotonic subagent telemetry before publishing and keeps canonical JSON for writeIfSubagentUnchanged",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("subagent-telemetry-thread");
      const runId = RunId.make("subagent-telemetry-run");
      const parentNodeId = NodeId.make("subagent-telemetry-root");
      const subagentId = NodeId.make("subagent-telemetry-child");
      const providerInstanceId = ProviderInstanceId.make("claude");
      const driver = ProviderDriverKind.make("claudeAgent");
      const thread: OrchestrationV2AppThread = {
        id: threadId,
        projectId: ProjectId.make("project"),
        title: "Subagent telemetry",
        createdBy: "user",
        creationSource: "web",
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "claude-opus-4-6" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        deletedAt: null,
        settledOverride: null,
        settledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        lastVisitedAt: null,
      };
      yield* sink.write({
        events: [
          {
            id: EventId.make("subagent-telemetry-thread-created"),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: thread,
          },
        ],
      });
      const baseSubagent: OrchestrationV2Subagent = {
        id: subagentId,
        threadId,
        runId,
        parentNodeId,
        origin: "provider_native",
        createdBy: "agent",
        driver,
        providerInstanceId,
        executionInstanceId: providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Audit.",
        title: "Audit",
        model: "claude-sonnet-4-6",
        executedModel: "claude-sonnet-4-6-20260401",
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };
      const wake1Usage = {
        inputTokens: 120,
        outputTokens: 100,
        includedInParentTurnUsage: true,
      };
      yield* sink.write({
        events: [
          {
            id: EventId.make("subagent-telemetry-wake1"),
            type: "subagent.updated",
            threadId,
            runId,
            nodeId: subagentId,
            driver,
            providerInstanceId,
            occurredAt: now,
            payload: { ...baseSubagent, tokenUsage: wake1Usage },
          },
        ],
      });
      const regressedCommitted = yield* sink.write({
        events: [
          {
            id: EventId.make("subagent-telemetry-regress"),
            type: "subagent.updated",
            threadId,
            runId,
            nodeId: subagentId,
            driver,
            providerInstanceId,
            occurredAt: now,
            payload: {
              ...baseSubagent,
              tokenUsage: {
                inputTokens: 120,
                cachedInputTokens: 20,
                outputTokens: 85,
                includedInParentTurnUsage: true,
              },
            },
          },
        ],
      });
      const published = regressedCommitted[0]?.event;
      assert.equal(published?.type, "subagent.updated");
      if (published?.type === "subagent.updated") {
        assert.deepEqual(published.payload.tokenUsage, wake1Usage);
      }
      const stored = (yield* projections.getThreadRecords(threadId, ["subagents"])).subagents[0];
      assert.isDefined(stored);
      assert.deepEqual(stored?.tokenUsage, wake1Usage);
      if (stored === undefined) return;
      // Cleanup CAS compares canonical encoded JSON; preserved telemetry must not break it.
      const cleanup = yield* sink.writeIfSubagentUnchanged({
        expected: stored,
        events: [
          {
            id: EventId.make("subagent-telemetry-cleanup"),
            type: "subagent.updated",
            threadId,
            runId,
            nodeId: subagentId,
            driver,
            providerInstanceId,
            occurredAt: now,
            payload: { ...stored, status: "interrupted", completedAt: now },
          },
        ],
      });
      assert.isTrue(cleanup.committed);
      const afterCleanup = (yield* projections.getThreadRecords(threadId, ["subagents"]))
        .subagents[0];
      assert.equal(afterCleanup?.status, "interrupted");
      assert.deepEqual(afterCleanup?.tokenUsage, wake1Usage);

      // Legacy SQLite rows where json_set appended completionDelivery at the end still pass CAS.
      const sql = yield* SqlClient.SqlClient;
      const withDelivery: OrchestrationV2Subagent = {
        ...afterCleanup!,
        completionDelivery: { state: "pending", observedByRunId: null },
      };
      yield* sink.write({
        events: [
          {
            id: EventId.make("subagent-telemetry-delivery"),
            type: "subagent.updated",
            threadId,
            runId,
            nodeId: subagentId,
            driver,
            providerInstanceId,
            occurredAt: now,
            payload: withDelivery,
          },
        ],
      });
      yield* sql`
        UPDATE orchestration_v2_projection_subagents
        SET payload_json = json_set(
          json_remove(payload_json, '$.completionDelivery'),
          '$.completionDelivery',
          json(json_extract(payload_json, '$.completionDelivery'))
        )
        WHERE subagent_id = ${subagentId}
      `;
      const legacyStored = (yield* projections.getThreadRecords(threadId, ["subagents"]))
        .subagents[0];
      assert.isDefined(legacyStored);
      if (legacyStored === undefined) return;
      const legacyCleanup = yield* sink.writeIfSubagentUnchanged({
        expected: legacyStored,
        events: [
          {
            id: EventId.make("subagent-telemetry-legacy-cleanup"),
            type: "subagent.updated",
            threadId,
            runId,
            nodeId: subagentId,
            driver,
            providerInstanceId,
            occurredAt: now,
            payload: { ...legacyStored, status: "cancelled" },
          },
        ],
      });
      assert.isTrue(legacyCleanup.committed);
    }).pipe(Effect.provide(layer)),
);
