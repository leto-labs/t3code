import { isGrantBackedManagedThread } from "../managedLaunch/threadStamp.ts";
import {
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  isSafeguardsContinuationEligible,
  safeguardsRotationCommandId,
} from "./safeguardsRefusal.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

function safeguardsRotationCommand(input: {
  readonly threadId: ThreadId;
  readonly failedRun: OrchestrationV2Run;
}): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> {
  const commandId = safeguardsRotationCommandId(input.threadId, input.failedRun.id);
  return {
    type: "message.dispatch",
    origin: "recovery",
    commandId,
    messageId: MessageId.make(commandId),
    threadId: input.threadId,
    modelSelection: input.failedRun.modelSelection,
    safeguardsContinuationOfRunId: input.failedRun.id,
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

/**
 * Automatically rotates a provider session once when a run fails with a session-level safeguards
 * refusal, keeping the same T3 thread ID and resuming from a clean summary of non-refused turns.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const dispatches = yield* FiberSet.make<void>();

  const recoverDelegatedChild = (threadId: ThreadId, sourceRunId: OrchestrationV2Run["id"]) =>
    threads.recoverDelegatedTask(threadId, { sourceRunId }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("orchestration-v2.safeguards-recovery.delegated-recover-failed", {
            threadId,
            sourceRunId,
            cause: Cause.pretty(cause),
          }),
      ),
    );

  const handleFailedRun = Effect.fn("SafeguardsRecoveryWorker.handleFailedRun")(
    function* (threadId: ThreadId, failedRun: OrchestrationV2Run) {
      if (failedRun.safeguardsContinuationOfRunId !== undefined) return false;
      const records = yield* projections
        .getThreadRecords(threadId, ["runs", "runtimeRequests", "contextHandoffs", "turnItems"], {
          turnItemTypes: ["error"],
          turnItemRunIds: [failedRun.id],
        })
        .pipe(
          Effect.catchTags({
            ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
          }),
        );
      if (
        records === null ||
        records.thread.delegationSealedAt != null ||
        isGrantBackedManagedThread(records.thread)
      )
        return false;
      const source = records.runs.find((candidate) => candidate.id === failedRun.id);
      if (
        !isSafeguardsContinuationEligible({
          thread: records.thread,
          source,
          runs: records.runs,
          runtimeRequests: records.runtimeRequests,
          contextHandoffs: records.contextHandoffs,
          turnItems: records.turnItems,
        })
      ) {
        return false;
      }

      yield* Effect.logInfo("Rotating provider session after safeguards refusal", {
        threadId,
        failedRunId: failedRun.id,
        providerInstanceId: failedRun.providerInstanceId,
      });
      yield* threads.dispatch(safeguardsRotationCommand({ threadId, failedRun }));
      return true;
    },
    (effect, threadId, failedRun) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("orchestration-v2.safeguards-recovery.dispatch-failed", {
              threadId,
              failedRunId: failedRun.id,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(false)),
        ),
        // Declined or errored child continuations still owe parent results; active continuations settle normally.
        Effect.tap(() => recoverDelegatedChild(threadId, failedRun.id)),
      ),
  );

  const handleEvent = (event: OrchestrationV2DomainEvent) =>
    event.type === "run.updated" && event.payload.status === "failed"
      ? handleFailedRun(event.threadId, event.payload)
      : Effect.succeed(false);

  const start = () =>
    forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "failed"
          ? FiberSet.run(
              dispatches,
              handleFailedRun(event.threadId, event.payload).pipe(Effect.asVoid),
            ).pipe(Effect.asVoid)
          : Effect.void,
      ),
    );

  return { handleEvent, start };
});

export const layer = Layer.effectDiscard(make.pipe(Effect.flatMap((service) => service.start())));
