import { assert, describe, expect, it } from "@effect/vitest";
import {
  ProjectId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    const queries = yield* Queue.unbounded<number>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const providers = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            streamChanges: Stream.fromQueue(providers),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
                Effect.as([]),
              ),
            // One armed thread resets at 60s.
            getLimitRecoveryWakeAt: (now) =>
              Effect.succeed(
                DateTime.toEpochMillis(now) < startMs + 60_000 ? startMs + 60_000 : null,
              ),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
            } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);
      yield* Queue.offer(events, {
        type: "turn-item.updated",
        payload: { type: "assistant_message" },
      } as never);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
      yield* TestClock.adjust("5 seconds");
      // A streaming item at 90s does not wake it; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
      yield* Queue.offer(providers, []);
      yield* TestClock.adjust("5 seconds");
      assert.equal(yield* Queue.take(queries), 100_000);
    }).pipe(Effect.provide(layer));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it.each(["daemon", "manual"] as const)("does not arm a grant-backed %s launch", (launchPath) => {
    const thread = failedThread(HOUR_MS, 0);
    assert.isNull(
      limitRecoveryCommand(
        {
          ...thread,
          managedLaunch: {
            launchPath,
            beadId: "example-bead",
            dispatchRequestId: "example-dispatch",
            projectId: ProjectId.make("example-project"),
          },
        },
        true,
        nowMs,
        true,
      ),
    );
  });

  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("does not revive old pool failures even after headroom returns", () => {
    const old = { ...failedThread(9 * 24 * HOUR_MS, 8 * 24 * HOUR_MS), usageLimitResetAt: null };
    const recent = failedThread(7 * 24 * HOUR_MS, 6 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(old, true, nowMs, false, undefined, { hasHeadroom: true }));
    assert.equal(
      limitRecoveryCommand(recent, true, nowMs, false, undefined, { hasHeadroom: true })?.type,
      "thread.metadata.update",
    );
  });

  it("keeps pool recovery eligible through eight days after a reported reset", () => {
    const thread = failedThread(20 * 24 * HOUR_MS, 7 * 24 * HOUR_MS);
    const availability = { hasHeadroom: false };
    assert.equal(
      limitRecoveryCommand(thread, true, nowMs, false, undefined, availability)?.type,
      "thread.metadata.update",
    );
    assert.isNull(
      limitRecoveryCommand(thread, true, nowMs + 2 * 24 * HOUR_MS, false, undefined, availability),
    );
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
    const sealed = { ...thread, delegationSealedAt: DateTime.makeUnsafe(nowMs) };
    assert.isNull(limitRecoveryCommand(sealed, true, nowMs));
  });
});

const resetAt = "2026-10-19T12:00:00.000Z";
const runId = RunId.make("limited-run");
const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
  id: ThreadId.make("limited-thread"),
  status: "failed",
  lastErrorClass: "usage_limit",
  latestRunId: runId,
  usageLimitResetAt: resetAt,
  latestRunCompletedAt: DateTime.makeUnsafe("2026-10-19T11:00:00.000Z"),
  updatedAt: DateTime.makeUnsafe("2026-10-19T11:00:00.000Z"),
  archivedAt: null,
  settledOverride: null,
  pendingRuntimeRequest: null,
  limitRecovery: { runId, resetAt, autoResume: true },
  snoozedUntil: null,
};

it.each(["active", "usage_limited"] as const)(
  "resumes a %s native goal at quota reset",
  (status) => {
    expect(limitRecoveryCommand(candidate, true, Date.parse(resetAt), false, status)).toMatchObject(
      {
        type: "message.dispatch",
        text: "/goal resume",
        usageLimitContinuationOfRunId: runId,
      },
    );
  },
);

it.each([undefined, "paused", "blocked", "complete", "budget_limited"] as const)(
  "does not activate a goal whose status is %s",
  (status) => {
    expect(limitRecoveryCommand(candidate, true, Date.parse(resetAt), false, status)).toMatchObject(
      {
        type: "message.dispatch",
        text: "Continue where you left off.",
      },
    );
  },
);

it("resumes an armed pool failure early when a member regains headroom", () => {
  expect(
    limitRecoveryCommand(candidate, true, Date.parse(resetAt) - 1, false, undefined, {
      hasHeadroom: true,
    }),
  ).toMatchObject({
    type: "message.dispatch",
    commandId: `limit-resume:${candidate.id}:${runId}:${Date.parse(resetAt)}:legacy`,
    usageLimitContinuationOfRunId: runId,
  });
});

it("arms a pool failure without a reported reset only when headroom returns", () => {
  const thread = { ...candidate, usageLimitResetAt: null, limitRecovery: null };
  expect(
    limitRecoveryCommand(thread, true, nowMs, false, undefined, { hasHeadroom: false }),
  ).toBeNull();
  const arm = limitRecoveryCommand(thread, true, nowMs, false, undefined, { hasHeadroom: true });
  expect(arm).toMatchObject({
    type: "thread.metadata.update",
    limitRecovery: { runId, autoResume: true, snooze: false },
  });
});

it("does not resume a goal before reset or after cancellation", () => {
  expect(
    limitRecoveryCommand(candidate, true, Date.parse(resetAt) - 1, false, "usage_limited"),
  ).toBeNull();
  expect(
    limitRecoveryCommand(
      { ...candidate, limitRecovery: { ...candidate.limitRecovery!, autoResume: false } },
      true,
      Date.parse(resetAt),
      false,
      "usage_limited",
    ),
  ).toBeNull();
});
