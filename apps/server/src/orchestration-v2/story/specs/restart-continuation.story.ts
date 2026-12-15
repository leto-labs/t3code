import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";

import { Provider, Story, Thread } from "../Story.ts";

describe("Spec: Server Restart Continuation & Recovery", () => {
  const autoContinueStory = Story.make({
    name: "restart-continuation-on",
    continueThreadsAfterServerUpdate: true,
  });

  const noContinueStory = Story.make({
    name: "restart-continuation-off",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect(
    "cancels an interrupted turn on startup and automatically continues it when enabled",
    () => {
      const t1 = Thread.ref("restart-auto");
      return autoContinueStory(
        Story.runningTurn(t1, "refactor parser"),

        // Server restarts while turn is running -> old run is cancelled, continuation turn starts.
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        Story.runs(t1, ["cancelled", "completed"]),
      );
    },
  );

  it.effect("continues a cancelled run whose shutdown prepare could not write", () => {
    const t1 = Thread.ref("failed-shutdown-prepare");
    return autoContinueStory(
      Story.runningTurn(t1, "refactor parser"),
      Story.reconcile("shutdown", { failShutdownPrepare: true, deferEffects: true }),
      Story.runs(t1, ["cancelled"]),
      Story.reconcile("startup"),
      Story.turnStarts(t1),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["cancelled", "completed"]),
      Story.projection(t1, ({ runs }) => {
        assert.equal(runs[1]?.restartContinuationOfRunId, runs[0]?.id);
      }),
    );
  });

  it.effect("continues a completed run with awaited work after failed shutdown prepare", () => {
    const t1 = Thread.ref("failed-shutdown-prepare-awaited");
    return autoContinueStory(
      Story.runningTurn(t1, "Run the suite"),
      Story.emit(
        Provider.backgroundTasks(t1, [
          { taskId: "test-suite", kind: "command", description: "Run tests", awaited: true },
        ]),
      ),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed"]),
      Story.reconcile("shutdown", { failShutdownPrepare: true, deferEffects: true }),
      Story.runs(t1, ["completed"]),
      Story.reconcile("startup"),
      Story.turnStarts(t1),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed"]),
      Story.projection(t1, ({ runs }) => {
        assert.equal(runs[1]?.restartContinuationOfRunId, runs[0]?.id);
      }),
    );
  });

  it.effect("defers auto-settlement until a queued Codex Auto restart continuation can run", () => {
    const t1 = Thread.ref("codex-auto-restart");
    const instanceId = ProviderInstanceId.make("codex_auto");
    const autoPool = Story.make({
      name: "codex-auto-restart",
      defaultModel: { instanceId, model: "codex-test" },
      providers: { codex_auto: { driver: "codex" } },
      continueThreadsAfterServerUpdate: true,
    });
    return autoPool(
      Story.runningTurn(t1, "Run the tests"),
      Story.emit(Provider.commandItem(t1, { id: "running-tests", command: "test" })),
      Story.reconcile("startup", { deferEffects: true }),
      Story.when(Thread.autoSettle(t1)),
      Story.rejected("OrchestratorDispatchError", /pending restart continuation/),
      Story.turnStarts(t1, undefined, { provider: autoPool.providers.codex_auto }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["cancelled", "completed"]),
      Story.projection(t1, ({ attempts, runs, thread }) => {
        assert.isNull(thread.settledOverride);
        assert.equal(runs[1]?.restartContinuationOfRunId, runs[0]?.id);
        assert.equal(runs[1]?.providerInstanceId, instanceId);
        assert.isDefined(attempts[0]?.nativeThreadId);
        assert.equal(attempts[1]?.nativeThreadId, attempts[0]?.nativeThreadId);
      }),
    );
  });

  it.effect("cancels an interrupted turn without continuing when continuation is disabled", () => {
    const t1 = Thread.ref("restart-disabled");
    return noContinueStory(
      Story.runningTurn(t1, "refactor parser"),

      // Server restarts with continuation disabled -> cancelled, no new startTurn.
      Story.reconcile("startup"),
      Story.runs(t1, ["cancelled"]),
    );
  });

  it.effect(
    "upgrades a cut blocking delegate_task to completionWake=always so it wakes its parent",
    () => {
      const parent = Thread.ref("cut-blocking-parent");
      const waited = Thread.ref("cut-blocking-waited");
      const asyncTask = Thread.ref("cut-blocking-async");
      return autoContinueStory(
        Story.runningTurn(parent, "coordinate tasks"),
        Story.when(
          Thread.delegate(parent, "blocking child", {
            as: waited,
            completionWake: "settled_only",
          }),
        ),
        Story.turnStarts(waited, /blocking child/),

        Story.when(
          Thread.delegate(parent, "async child", {
            as: asyncTask,
            completionWake: "always",
          }),
        ),
        Story.turnStarts(asyncTask, /async child/),

        // Restart cuts parent and both children; blocking child is upgraded to wake its parent.
        Story.reconcile("startup"),
        Story.projection(parent, (p) => {
          const waitedTask = p.subagents.find((task) => task.prompt === "blocking child");
          const asyncSub = p.subagents.find((task) => task.prompt === "async child");
          assert.equal(waitedTask?.completionWake, "always");
          assert.equal(asyncSub?.completionWake, "always");
        }),

        // Answer continuations spawned by startup recovery.
        Story.call(Provider.startTurn, { threadId: parent }),
        Story.succeed(Provider.startTurn),
        Story.call(Provider.startTurn, { threadId: waited }),
        Story.succeed(Provider.startTurn),
        Story.call(Provider.startTurn, { threadId: asyncTask }),
        Story.succeed(Provider.startTurn),
      );
    },
  );

  it.effect(
    "continues a cut run ahead of queued follow-ups, leaving queued follow-ups held",
    () => {
      const t1 = Thread.ref("restart-queued");
      return autoContinueStory(
        Story.runningTurn(t1, "first task"),
        Story.when(Thread.queue(t1, "queued follow-up")),
        Story.runs(t1, ["running", "queued"]),

        // Restart cancels run 1 and runs continuation FIRST while keeping the queued follow-up held.
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        Story.projection(t1, (p) => {
          const queued = p.runs.find((r) => r.status === "queued");
          assert.isDefined(queued);
          assert.isTrue(queued.queueHeld);
        }),
      );
    },
  );

  it.effect("does not continue a run the user already asked to stop before the restart", () => {
    const t1 = Thread.ref("restart-after-stop");
    return autoContinueStory(
      Story.runningTurn(t1, "stop me before restart"),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),

      // Process dies while interruptTurn is in flight; startup recovery must NOT resume the stopped run.
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.projection(t1, (p) => {
        assert.equal(p.runs.length, 1);
        assert.notEqual(p.runs[0]?.status, "running");
      }),
    );
  });
});
