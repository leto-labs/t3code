import { expect, it } from "@effect/vitest";
import { NodeId, ProviderSessionId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { makeAutoPoolAdapter } from "./AutoPoolAdapter.ts";
import { CodexAutoCapabilities } from "./Drivers/CodexAutoProvider.ts";
import { CODEX_AUTO_MODEL, codexAutoFixture } from "./testUtils/codexAuto.ts";

it.effect("attributes native subagents to their pool member and settles its results", () =>
  Effect.gen(function* () {
    const member = codexAutoFixture("seat").member();
    const poolId = ProviderInstanceId.make("codex_auto");
    const executingSeat = ProviderInstanceId.make("already-attributed");
    const driver = member.snapshot.driver;
    const threadId = ThreadId.make("parent");
    const providerSessionId = ProviderSessionId.make("pool-session");
    const modelSelection = { instanceId: poolId, model: CODEX_AUTO_MODEL };
    const now = yield* DateTime.now;
    const subagent: OrchestrationV2Subagent = {
      id: NodeId.make("native-child"),
      threadId,
      runId: null,
      parentNodeId: NodeId.make("parent-node"),
      origin: "provider_native",
      createdBy: "agent",
      driver,
      providerInstanceId: poolId,
      providerThreadId: null,
      childThreadId: ThreadId.make("child"),
      nativeTaskRef: null,
      prompt: "",
      title: null,
      model: null,
      status: "idle",
      result: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };
    const update = {
      type: "subagent.updated",
      driver,
      subagent,
    } satisfies ProviderAdapter.ProviderAdapterEvent;
    const result: OrchestrationV2TurnItem = {
      id: TurnItemId.make("command"),
      type: "command_execution",
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      input: "ls",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };
    // As Codex does, by the object itself.
    const undelivered = new Set<OrchestrationV2TurnItem>([result]);
    const unused = () => Effect.die("unexpected pool operation");
    const adapter = makeAutoPoolAdapter({
      instanceId: poolId,
      driver,
      label: "Codex Auto",
      capabilities: CodexAutoCapabilities,
      quotaFailure: () => undefined,
      router: {
        reserve: (_threadId, _selection, _projectId, _exclude, threadClass) =>
          Effect.sync(() => {
            expect(threadClass).toBe("ephemeral");
            return {
              ...member,
              modelSelection: { ...modelSelection, instanceId: member.instance.instanceId },
            };
          }),
        release: () => Effect.void,
        preview: unused,
        reserveCurrent: unused,
        hasUsageAllowance: unused,
        normalizeSelection: unused,
        refreshUsage: unused,
        refreshStale: unused,
      },
      openNative: (_member, sessionInput) =>
        Effect.gen(function* () {
          expect(yield* ProviderAdapter.claimProcessEnvironmentFor(sessionInput.threadId)).toEqual({
            T3CODE_CLAIM_CREDENTIAL: "test-claim",
          });
          expect(
            yield* ProviderAdapter.claimProcessEnvironmentFor(ThreadId.make("unrelated")),
          ).toEqual({});
          return {
            instanceId: poolId,
            driver,
            providerSessionId,
            providerSession: {
              id: providerSessionId,
              driver,
              providerInstanceId: poolId,
              status: "ready",
              cwd: "/test-workspace",
              model: CODEX_AUTO_MODEL,
              capabilities: CodexAutoCapabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            isReusable: Effect.succeed(true),
            events: Stream.make(
              update,
              { ...update, subagent: { ...subagent, executionInstanceId: poolId } },
              { ...update, subagent: { ...subagent, executionInstanceId: executingSeat } },
              { type: "turn_item.updated", driver, turnItem: result },
            ),
            hasPendingBackgroundWork: Effect.sync(() => undelivered.size > 0),
            onTurnItemDelivered: (item) => undelivered.delete(item),
            ensureThread: unused,
            resumeThread: unused,
            startTurn: unused,
            steerTurn: unused,
            interruptTurn: unused,
            respondToRuntimeRequest: unused,
            readThreadSnapshot: unused,
            rollbackThread: unused,
            forkThread: unused,
          };
        }),
    });
    const session = yield* adapter
      .openSession({
        threadId,
        autoPoolThreadClass: "ephemeral",
        providerSessionId,
        modelSelection,
        runtimePolicy: { cwd: null, runtimeMode: "full-access", interactionMode: "default" },
      })
      .pipe(
        Effect.provideService(ProviderAdapter.ClaimProcessEnvironment, {
          threadId,
          T3CODE_CLAIM_CREDENTIAL: "test-claim",
        }),
      );
    const events = yield* session.events.pipe(Stream.take(4), Stream.runCollect);
    expect(events.slice(0, 3)).toEqual([
      { ...update, subagent: { ...subagent, executionInstanceId: member.instance.instanceId } },
      { ...update, subagent: { ...subagent, executionInstanceId: member.instance.instanceId } },
      { ...update, subagent: { ...subagent, executionInstanceId: executingSeat } },
    ]);
    for (const event of events)
      if (event.type === "turn_item.updated") session.onTurnItemDelivered?.(event.turnItem);
    // Else the session counts as busy for good: it is never closed and cannot change provider.
    expect(yield* session.hasPendingBackgroundWork ?? Effect.void).toBe(false);
  }),
);
