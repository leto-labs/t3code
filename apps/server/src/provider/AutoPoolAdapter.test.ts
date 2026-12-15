import { expect, it } from "@effect/vitest";
import { NodeId, ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { makeAutoPoolAdapter } from "./AutoPoolAdapter.ts";
import { CodexAutoCapabilities } from "./Drivers/CodexAutoProvider.ts";
import { CODEX_AUTO_MODEL, codexAutoFixture } from "./testUtils/codexAuto.ts";

it.effect("attributes forwarded native subagents to their pool member", () =>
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
    const unused = () => Effect.die("unexpected pool operation");
    const adapter = makeAutoPoolAdapter({
      instanceId: poolId,
      driver,
      label: "Codex Auto",
      capabilities: CodexAutoCapabilities,
      quotaFailure: () => undefined,
      router: {
        reserve: () =>
          Effect.succeed({
            ...member,
            modelSelection: { ...modelSelection, instanceId: member.instance.instanceId },
          }),
        release: () => Effect.void,
        reserveCurrent: unused,
        hasUsageAllowance: unused,
        normalizeSelection: unused,
        refreshUsage: unused,
        refreshStale: unused,
      },
      openNative: () =>
        Effect.succeed({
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
          ),
          ensureThread: unused,
          resumeThread: unused,
          startTurn: unused,
          steerTurn: unused,
          interruptTurn: unused,
          respondToRuntimeRequest: unused,
          readThreadSnapshot: unused,
          rollbackThread: unused,
          forkThread: unused,
        }),
    });
    const session = yield* adapter.openSession({
      threadId,
      providerSessionId,
      modelSelection,
      runtimePolicy: { cwd: null, runtimeMode: "full-access", interactionMode: "default" },
    });
    expect(yield* session.events.pipe(Stream.take(3), Stream.runCollect)).toEqual([
      { ...update, subagent: { ...subagent, executionInstanceId: member.instance.instanceId } },
      { ...update, subagent: { ...subagent, executionInstanceId: member.instance.instanceId } },
      { ...update, subagent: { ...subagent, executionInstanceId: executingSeat } },
    ]);
  }),
);
