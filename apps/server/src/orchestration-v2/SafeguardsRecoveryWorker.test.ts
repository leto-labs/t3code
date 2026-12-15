import { assert, describe, it } from "@effect/vitest";
import {
  ContextHandoffId,
  ContextTransferId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  isAutoRotatableSafeguardsFailure,
  isModelRefusalFailure,
  isSafeguardsContinuationEligible,
} from "./safeguardsRefusal.ts";

describe("isModelRefusalFailure & isAutoRotatableSafeguardsFailure", () => {
  it("recognizes refusal failure codes across Claude, ACP, and Codex", () => {
    assert.isTrue(isModelRefusalFailure({ code: "model_refusal" }));
    assert.isTrue(isModelRefusalFailure({ code: "refusal" }));
    assert.isTrue(isModelRefusalFailure({ code: "content_policy_violation" }));
    assert.isTrue(isModelRefusalFailure({ code: "content_filter" }));
    assert.isFalse(isModelRefusalFailure({ code: "api_error_429" }));
    assert.isFalse(isModelRefusalFailure({ code: "other" }));
    assert.isFalse(isModelRefusalFailure({ code: null }));
    assert.isFalse(isModelRefusalFailure(undefined));
  });

  it("requires positive session-level evidence and rejects single-message and ACP request refusals", () => {
    assert.isFalse(
      isAutoRotatableSafeguardsFailure(
        {
          code: "model_refusal",
          message: "API Error: Claude's safeguards flagged this message.",
        },
        3,
      ),
    );
    assert.isFalse(
      isAutoRotatableSafeguardsFailure(
        {
          code: "refusal",
          message:
            "The agent refused this request. The agent's next turn won't include this message or its reply.",
        },
        1,
      ),
    );
    assert.isFalse(
      isAutoRotatableSafeguardsFailure(
        {
          code: "refusal",
          message:
            "The agent refused this request. The agent's next turn won't include this message or its reply.",
        },
        2,
      ),
    );
    assert.isFalse(
      isAutoRotatableSafeguardsFailure(
        { code: "content_policy_violation", message: "Your request violated content policy." },
        2,
      ),
    );
    assert.isTrue(
      isAutoRotatableSafeguardsFailure(
        {
          code: "model_refusal",
          message: "API Error: Claude's safeguards flagged this session.",
        },
        1,
      ),
    );
    assert.isTrue(
      isAutoRotatableSafeguardsFailure(
        {
          code: "model_refusal",
          message: "API Error: 400 Output blocked by content filtering policy",
        },
        2,
      ),
    );
    assert.isFalse(
      isAutoRotatableSafeguardsFailure(
        {
          code: "model_refusal",
          message: "API Error: 400 Output blocked by content filtering policy",
        },
        1,
      ),
    );
  });
});

const NOW = DateTime.makeUnsafe("2026-12-03T10:00:00.000Z");
const MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-4-6",
} as const;

const makeRun = (overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run => ({
  id: RunId.make("run:refused-1"),
  threadId: ThreadId.make("thread:refused"),
  ordinal: 2,
  providerInstanceId: MODEL_SELECTION.instanceId,
  modelSelection: MODEL_SELECTION,
  providerThreadId: ProviderThreadId.make("pt:1"),
  userMessageId: MessageId.make("msg:2"),
  rootNodeId: NodeId.make("node:root-2"),
  activeAttemptId: null,
  status: "failed",
  requestedAt: NOW,
  startedAt: NOW,
  completedAt: NOW,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const makeRecords = (input: {
  readonly run: OrchestrationV2Run;
  readonly extraRuns?: ReadonlyArray<OrchestrationV2Run>;
  readonly failureCode?: string;
  readonly failureMessage?: string;
  readonly archived?: boolean;
  readonly settled?: boolean;
  readonly pendingRequest?: boolean;
  readonly alreadyRenewedHandoff?: boolean;
  readonly switchedProvider?: boolean;
  readonly managed?: "daemon" | "manual";
}) => ({
  thread: {
    id: input.run.threadId,
    projectId: ProjectId.make("project:1"),
    title: "Refused thread",
    ...(input.managed === undefined
      ? {}
      : {
          managedLaunch: {
            launchPath: input.managed,
            beadId: "example-bead",
            dispatchRequestId: "example-dispatch",
            projectId: ProjectId.make("project:1"),
          },
        }),
    archivedAt: input.archived ? NOW : null,
    deletedAt: null,
    settledOverride: input.settled ? ("settled" as const) : null,
    providerInstanceId: input.switchedProvider
      ? ProviderInstanceId.make("codex")
      : input.run.providerInstanceId,
    modelSelection: input.switchedProvider
      ? { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.2-sol" }
      : input.run.modelSelection,
    activeProviderThreadId: input.run.providerThreadId,
  },
  runs: [input.run, ...(input.extraRuns ?? [])],
  runtimeRequests: input.pendingRequest
    ? [
        {
          id: RuntimeRequestId.make("req:1"),
          nodeId: input.run.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input" as const,
          status: "pending" as const,
          responseCapability: { type: "message" as const },
          createdAt: NOW,
          resolvedAt: null,
        },
      ]
    : [],
  contextHandoffs: input.alreadyRenewedHandoff
    ? [
        {
          id: ContextHandoffId.make("handoff:1"),
          threadId: input.run.threadId,
          targetRunId: input.run.id,
          transferId: ContextTransferId.make("transfer:1"),
          fromProviderThreadIds: [input.run.providerThreadId!],
          toProviderThreadId: input.run.providerThreadId!,
          fromProviderInstanceId: input.run.providerInstanceId,
          toProviderInstanceId: input.run.providerInstanceId,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "full_thread_summary" as const,
          summaryText: "summary",
          createdAt: NOW,
        },
      ]
    : [],
  turnItems:
    input.failureCode === undefined
      ? []
      : [
          {
            id: TurnItemId.make("item:err-1"),
            threadId: input.run.threadId,
            runId: input.run.id,
            nodeId: input.run.rootNodeId,
            providerThreadId: input.run.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "failed" as const,
            title: "Provider error",
            startedAt: NOW,
            completedAt: NOW,
            updatedAt: NOW,
            type: "error" as const,
            failure: {
              class: "provider_error" as const,
              code: input.failureCode,
              message: input.failureMessage ?? "Safeguards flagged this session.",
              retryable: false,
            },
          },
        ],
});

describe("safeguards continuation eligibility", () => {
  it.each(["model_refusal", "refusal", "content_policy_violation"] as const)(
    "offers a continuation on %s session refusal even when a later queued run was cancelled",
    (failureCode) => {
      const run = makeRun();
      const cancelledQueuedRun = makeRun({
        id: RunId.make("run:cancelled-later"),
        ordinal: 3,
        status: "cancelled",
        startedAt: null,
      });
      const records = makeRecords({ run, extraRuns: [cancelledQueuedRun], failureCode });
      assert.isTrue(isSafeguardsContinuationEligible({ ...records, source: run }));
    },
  );

  it("only rotates the current failed run of an eligible thread", () => {
    const scenarios = [
      ...(["daemon", "manual"] as const).map((managed) => ({
        name: `managed ${managed} launch`,
        run: makeRun(),
        records: (run: OrchestrationV2Run) =>
          makeRecords({ run, failureCode: "model_refusal", managed }),
      })),
      {
        name: "already a safeguards continuation",
        run: makeRun({ safeguardsContinuationOfRunId: RunId.make("run:earlier") }),
        records: (run: OrchestrationV2Run) => makeRecords({ run, failureCode: "model_refusal" }),
      },
      {
        name: "run already started on a renewed summary handoff",
        run: makeRun(),
        records: (run: OrchestrationV2Run) =>
          makeRecords({ run, failureCode: "model_refusal", alreadyRenewedHandoff: true }),
      },
      {
        name: "explicit single-message content refusal",
        run: makeRun(),
        records: (run: OrchestrationV2Run) =>
          makeRecords({
            run,
            failureCode: "model_refusal",
            failureMessage: "API Error: Claude's safeguards flagged this message.",
          }),
      },
      {
        name: "provider switched after refusal",
        run: makeRun(),
        records: (run: OrchestrationV2Run) =>
          makeRecords({ run, failureCode: "model_refusal", switchedProvider: true }),
      },
      {
        name: "non-refusal error",
        run: makeRun(),
        records: (run: OrchestrationV2Run) => makeRecords({ run, failureCode: "internal_error" }),
      },
      {
        name: "archived thread",
        run: makeRun(),
        records: (run: OrchestrationV2Run) =>
          makeRecords({ run, failureCode: "model_refusal", archived: true }),
      },
      {
        name: "settled thread",
        run: makeRun(),
        records: (run: OrchestrationV2Run) =>
          makeRecords({ run, failureCode: "model_refusal", settled: true }),
      },
      {
        name: "thread with pending runtime request",
        run: makeRun(),
        records: (run: OrchestrationV2Run) =>
          makeRecords({ run, failureCode: "model_refusal", pendingRequest: true }),
      },
    ];

    for (const scenario of scenarios) {
      assert.isFalse(
        isSafeguardsContinuationEligible({
          ...scenario.records(scenario.run),
          source: scenario.run,
        }),
        scenario.name,
      );
    }
  });
});
