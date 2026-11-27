import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

// A delegated task whose child runs in a linked environment is recorded on
// its parent without a child thread here, and completing it wakes the parent
// the way a local child's result does.

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for delegated task records"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

/** Every parent wake the orchestrator offers, for the tests to read. */
class Offers extends Context.Service<
  Offers,
  Ref.Ref<ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>>
>()("t3/orchestration-v2/RemoteDelegatedTask.test/Offers") {}
const layerOffers = Layer.effect(
  Offers,
  Ref.make<ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>>([]),
);
/** Runs once, right after the next remote result's read of its parent, before its commit. */
let afterRemoteCompleteRead:
  | { readonly threadId: ThreadId; readonly run: Effect.Effect<void> }
  | undefined;
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "remote-delegated-task" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.effect(
        ProviderContinuationRequests.ProviderContinuationRequests,
        Offers.pipe(
          Effect.map((offers) => ({
            offer: (request: ProviderContinuationRequests.ProviderContinuationRequest) =>
              Ref.update(offers, (seen) => [...seen, request]),
            take: Effect.never,
          })),
        ),
      ).pipe(Layer.provide(layerOffers)),
      wrapProjectionStore: (store) => ({
        ...store,
        getThreadRecords: (threadId, fields, filter) =>
          Effect.gen(function* () {
            const records = yield* store.getThreadRecords(threadId, fields, filter);
            const hook = afterRemoteCompleteRead;
            if (hook?.threadId === threadId && filter?.omitSettledSubagents !== undefined) {
              afterRemoteCompleteRead = undefined;
              yield* hook.run;
            }
            return records;
          }),
      }),
    },
  ),
  // The same memoized offers the queue above records into.
  layerOffers,
);

/** A parent thread whose run is live, as when its agent calls delegate_task. */
const seedLiveParent = (name: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(`thread:${name}`);
    const runId = RunId.make(`run:${name}`);
    const rootNodeId = NodeId.make(`node:${name}:root`);
    const providerThreadId = ProviderThreadId.make(`provider-thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:create:${name}`),
      threadId,
      projectId: ProjectId.make("project:remote-delegated-task"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* sink.write({
      commandId: CommandId.make(`command:seed:${name}`),
      events: [
        {
          id: EventId.make(`event:seed-provider-thread:${name}`),
          type: "provider-thread.updated",
          threadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: rootNodeId,
            nativeThreadRef: { driver, nativeId: `native:${name}`, strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`event:seed-node:${name}`),
          type: "node.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: rootNodeId,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make(`event:seed-run:${name}`),
          type: "run.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:seed-user:${name}`),
            rootNodeId,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    return { threadId, runId, rootNodeId };
  });

const remoteChild = {
  environmentId: EnvironmentId.make("environment:box"),
  threadId: ThreadId.make("thread:on-the-box"),
  label: "Box",
};

it.layer(layerTest)("a delegated task in a linked environment", (it) => {
  it.effect("is recorded on its parent without a child thread here, once", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seedLiveParent("records");
      const request = {
        type: "delegated_task.remote.request" as const,
        commandId: CommandId.make("command:remote-delegate:records"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        task: "Run the suite there.",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild,
        completionWake: "always" as const,
      };
      yield* orchestrator.dispatch(request);
      yield* orchestrator.dispatch(request);
      const projection = yield* orchestrator.getThreadProjection(parent.threadId);
      assert.equal(projection.subagents.length, 1);
      const [task] = projection.subagents;
      assert.equal(task?.childThreadId, null);
      assert.deepEqual(task?.remoteChild, remoteChild);
      assert.deepEqual(task?.modelSelection, modelSelection);
      assert.equal(task?.status, "running");
      const item = projection.turnItems.find((candidate) => candidate.type === "subagent");
      assert.deepEqual(item?.type === "subagent" ? item.remoteChild : undefined, remoteChild);
      // No thread was created here for the child.
      assert.equal(yield* orchestrator.getThreadShell(remoteChild.threadId), null);
      const other = yield* seedLiveParent("records-no-task");
      const index = yield* (yield* ProjectionStore.ProjectionStoreV2).listActiveShellIndex();
      assert.isTrue(index.find((entry) => entry.id === parent.threadId)?.hasRemoteTasks);
      assert.isFalse(index.find((entry) => entry.id === other.threadId)?.hasRemoteTasks);
      // Nothing here can cancel the task there, so it must not block archiving.
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:archive:records"),
        threadId: parent.threadId,
      });
      assert.isNotNull((yield* orchestrator.getThreadShell(parent.threadId))?.archivedAt);
    }),
  );

  it.effect("wakes its parent with the result when it completes there", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seedLiveParent("completes");
      const recorded = yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("command:remote-delegate:completes"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        task: "Run the suite there.",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild,
        completionWake: "always",
      });
      const taskEvent = recorded.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const taskId =
        taskEvent?.event.type === "subagent.updated" ? taskEvent.event.payload.id : undefined;
      assert.isDefined(taskId);
      // Until it completes, it is open, and a restarted follower picks it up.
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const openFor = projections.getOpenRemoteDelegatedTasks.pipe(
        Effect.map((open) => open.filter((task) => task.parentThreadId === parent.threadId)),
      );
      assert.deepEqual(yield* openFor, [{ parentThreadId: parent.threadId, taskId: taskId! }]);
      const offers = yield* Offers;
      yield* Ref.set(offers, []);
      const complete = (result: string) =>
        orchestrator.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make(`command:remote-complete:${result}`),
          parentThreadId: parent.threadId,
          taskId: taskId!,
          status: "completed",
          result,
          stoppedThere: "ran-out",
        });
      yield* complete("All 412 tests pass on the box.");
      // A second report is refused, so the first result stands.
      const late = yield* complete("A late, different answer.").pipe(Effect.flip);
      assert.equal(late._tag, "OrchestratorDispatchError");

      const projection = yield* orchestrator.getThreadProjection(parent.threadId);
      const task = projection.subagents.find((candidate) => candidate.id === taskId);
      assert.equal(task?.status, "completed");
      assert.equal(task?.result, "All 412 tests pass on the box.");
      // The live parent run claimed it, so task_status acknowledges it as for a local child.
      assert.equal(task?.completionDelivery?.state, "claimed");
      // Nothing is left for the follower to pick up after a restart.
      assert.deepEqual(yield* openFor, []);
      const item = projection.turnItems.find(
        (candidate) => candidate.type === "subagent" && candidate.subagentId === taskId,
      );
      assert.equal(item?.status, "completed");
      // The parent's live run is offered the delivery, as for a local child.
      const delivery = projection.runs.find((run) => run.id === parent.runId)?.delegatedCompletion
        ?.delivery;
      assert.deepEqual(delivery?.taskIds, [taskId]);
      const offered = yield* Ref.get(offers);
      assert.equal(offered.length, 1);
      assert.equal(offered[0]?.threadId, parent.threadId);
    }),
  );

  it.effect("keeps a parent run's finalization that lands while its result is being recorded", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seedLiveParent("finalizes-meanwhile");
      yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("command:remote-delegate:finalizes-meanwhile"),
        parentThreadId: parent.threadId,
        parentRunId: parent.runId,
        parentNodeId: parent.rootNodeId,
        task: "Run the suite there.",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild,
        completionWake: "always",
      });
      const before = yield* orchestrator.getThreadProjection(parent.threadId);
      const taskId = before.subagents[0]!.id;
      const { delegatedCompletion: _cohort, ...liveRun } = before.runs.find(
        (run) => run.id === parent.runId,
      )!;
      // The parent's only turn ends after the result read its run as live but before it commits.
      afterRemoteCompleteRead = {
        threadId: parent.threadId,
        run: Effect.gen(function* () {
          const completedAt = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                id: EventId.make("event:finalize:finalizes-meanwhile"),
                type: "run.updated",
                threadId: parent.threadId,
                runId: parent.runId,
                nodeId: parent.rootNodeId,
                providerInstanceId: instanceId,
                occurredAt: completedAt,
                payload: { ...liveRun, status: "completed", completedAt },
              },
            ],
          });
        }).pipe(Effect.orDie),
      };
      const offers = yield* Offers;
      yield* Ref.set(offers, []);
      yield* orchestrator.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make("command:remote-complete:finalizes-meanwhile"),
        parentThreadId: parent.threadId,
        taskId,
        status: "completed",
        result: "Done there.",
        stoppedThere: "ran-out",
      });
      assert.isUndefined(afterRemoteCompleteRead);

      const settled = yield* orchestrator.getThreadProjection(parent.threadId);
      const parentRun = settled.runs.find((run) => run.id === parent.runId)!;
      // The result must not put the finished run back to running.
      assert.equal(parentRun.status, "completed");
      assert.isNotNull(parentRun.completedAt);
      const delivery = parentRun.delegatedCompletion?.delivery;
      assert.equal(parentRun.delegatedCompletion?.disposition, "open");
      assert.deepEqual(delivery?.taskIds, [taskId]);
      const [offer] = yield* Ref.get(offers);
      assert.equal(offer?.delegatedCompletion?.messageId, delivery?.messageId);
      // The wake the continuation dispatches starts a turn instead of queueing behind the parent.
      const dispatched = yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:wake:finalizes-meanwhile"),
        threadId: parent.threadId,
        messageId: delivery!.messageId,
        text: "Delegated task completed.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: {
          parentRunId: parent.runId,
          generation: delivery!.generation,
          taskIds: delivery!.taskIds,
        },
      });
      const wake = dispatched.storedEvents.flatMap(({ event }) =>
        event.type === "run.created" && event.payload.userMessageId === delivery!.messageId
          ? [event.payload]
          : [],
      )[0];
      assert.isDefined(wake);
      assert.notEqual(wake?.status, "queued");
    }),
  );
  it.effect.each(["cancel", "settle"] as const)(
    "preserves a concurrent parent run update when a wake ends through %s",
    (action) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const parent = yield* seedLiveParent(`wake-${action}`);
        const { threadId, runId } = parent;
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.request",
          commandId: CommandId.make(`command:request-wake-${action}`),
          parentThreadId: threadId,
          parentRunId: runId,
          parentNodeId: parent.rootNodeId,
          task: "Complete the work.",
          driver: ProviderDriverKind.make("remote"),
          modelSelection,
          remoteChild,
          completionWake: "always",
        });
        const pending = yield* orchestrator.getThreadProjection(threadId);
        const taskId = pending.subagents[0]!.id;
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make(`command:complete-wake-${action}`),
          parentThreadId: threadId,
          taskId,
          status: "completed",
          result: "Done.",
          stoppedThere: "ran-out",
        });
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const parentRun = projection.runs.find((run) => run.id === runId)!;
        const delivery = parentRun.delegatedCompletion!.delivery!;
        const now = yield* DateTime.now;
        const writeRun = (run: typeof parentRun) =>
          sink.write({
            events: [
              {
                id: EventId.make(
                  `event:wake-${action}:${run.id}:${run.checkpointId ?? run.status}`,
                ),
                type: "run.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: run,
              },
            ],
          });
        const completedParent = { ...parentRun, status: "completed" as const, completedAt: now };
        if (action === "settle") yield* writeRun(completedParent);
        const dispatched = yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:send-wake-${action}`),
          threadId,
          messageId: delivery.messageId,
          text: "Delegated task completed.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
          delegatedCompletion: {
            parentRunId: runId,
            generation: delivery.generation,
            taskIds: [taskId],
          },
        });
        const wake = dispatched.storedEvents.flatMap(({ event }) =>
          event.type === "run.created" ? [event.payload] : [],
        )[0]!;
        const checkpointId = CheckpointId.make(`checkpoint:wake-${action}`);
        const recordCheckpoint = writeRun({ ...completedParent, checkpointId }).pipe(Effect.orDie);
        const cancelId = CommandId.make("command:cancel-wake-race");
        let raced = false;

        if (action === "cancel") {
          assert.equal(wake.status, "queued");
          const commit = sink.commitCommand;
          yield* Effect.acquireUseRelease(
            Effect.sync(() =>
              vi.spyOn(sink, "commitCommand").mockImplementation((input) =>
                Effect.gen(function* () {
                  if (input.commandId === cancelId) {
                    raced = true;
                    yield* recordCheckpoint;
                  }
                  return yield* commit(input);
                }),
              ),
            ),
            () =>
              orchestrator.dispatch({
                type: "queued-run.cancel",
                commandId: cancelId,
                threadId,
                runId: wake.id,
              }),
            (spy) => Effect.sync(() => spy.mockRestore()),
          );
        } else {
          const write = sink.writeWithEffects;
          yield* Effect.acquireUseRelease(
            Effect.sync(() =>
              vi.spyOn(sink, "writeWithEffects").mockImplementation((input) =>
                Effect.gen(function* () {
                  if (
                    !raced &&
                    input.events.some(
                      (event) =>
                        event.type === "subagent.updated" &&
                        event.payload.id === taskId &&
                        event.payload.completionDelivery?.state === "delivered",
                    )
                  ) {
                    raced = true;
                    yield* recordCheckpoint;
                  }
                  return yield* write(input);
                }),
              ),
            ),
            () =>
              writeRun({ ...wake, status: "completed", completedAt: now }).pipe(
                Effect.andThen(orchestrator.recoverDelegatedTasks),
              ),
            (spy) => Effect.sync(() => spy.mockRestore()),
          );
        }
        assert.isTrue(raced);
        const settled = yield* orchestrator.getThreadProjection(threadId);
        const run = settled.runs.find((row) => row.id === runId)!;
        assert.equal(run.status, "completed");
        assert.deepEqual(run.completedAt, now);
        assert.equal(run.checkpointId, checkpointId);
        assert.isNull(run.delegatedCompletion?.delivery);
        assert.equal(
          settled.subagents[0]?.completionDelivery?.state,
          action === "cancel" ? "disposed" : "delivered",
        );
      }),
  );
});
