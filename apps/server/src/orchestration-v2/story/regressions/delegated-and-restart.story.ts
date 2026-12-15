import { assert, describe, it } from "@effect/vitest";

import { CheckpointId, EventId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../Story.ts";

/**
 * High-consequence regression guards migrated from DelegatedCompletionDelivery & RestartContinuation.
 */
describe("Regressions: Delegated Completion & Restart Recovery", () => {
  const autoContinueStory = Story.make({
    name: "delegated-restart-regressions-on",
    continueThreadsAfterServerUpdate: true,
  });

  const noContinueStory = Story.make({
    name: "delegated-restart-regressions-off",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect.each(["child follow-up", "steering restart"] as const)(
    "preserves a concurrent parent run write during a %s",
    (scenario) => {
      const parent = Thread.ref("cohort-write-parent");
      const child = Thread.ref("cohort-write-child");
      const checkpointId = CheckpointId.make("checkpoint:cohort-write");
      const followup = scenario === "child follow-up";
      let recorded = false;
      const story = Story.make({
        name: `cohort-write-${scenario}`,
        providers: {
          codex: {
            driver: "codex",
            capabilities: {
              turns: {
                supportsActiveSteering: false,
                supportsSteeringByInterruptRestart: true,
              },
            },
          },
        },
        beforeCommit: Effect.fn("Story.concurrentParentRunWrite")(function* (events, sink) {
          const message = followup ? "Review the follow-up" : "Check the logs too";
          if (
            recorded ||
            !events.some(
              (event) => event.type === "message.updated" && event.payload.text === message,
            )
          )
            return;
          const change = events.find(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === parent &&
              event.payload.ordinal === 1 &&
              event.payload.delegatedCompletion?.disposition === "open" &&
              (followup
                ? event.payload.delegatedCompletion.reopenedAfterStop === true
                : event.payload.delegatedCompletion.delivery === null),
          );
          if (change?.type !== "run.updated") return;
          recorded = true;
          const { delegatedCompletion: _cohort, ...run } = change.payload;
          yield* sink
            .write({
              events: [
                {
                  ...change,
                  id: EventId.make("event:cohort-write-checkpoint"),
                  payload: {
                    ...run,
                    status: "completed",
                    completedAt: change.occurredAt,
                    checkpointId,
                  },
                },
              ],
            })
            .pipe(Effect.orDie);
        }),
      });
      return story(
        Story.runningTurn(parent, "Coordinate work"),
        Story.when(
          Thread.delegate(parent, "Review the changes", {
            as: child,
            completionWake: "settled_only",
          }),
        ),
        Story.turnStarts(child, /Review the changes/),
        ...(followup ? [] : [Story.emit(Provider.turnCompleted(parent))]),
        Story.emit(Provider.assistantMessage(child, "REVIEW_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        ...(followup
          ? [
              Story.when(Thread.stop(parent)),
              Story.call(Provider.interruptTurn, { threadId: parent }),
              Story.when(Thread.send(child, "Review the follow-up")),
              Story.turnStarts(child, "Review the follow-up"),
              Story.succeed(Provider.interruptTurn),
              Story.emit(Provider.turnInterrupted(parent)),
            ]
          : [
              Story.turnStarts(parent, /REVIEW_RESULT/),
              Story.when(Thread.steer(parent, "Check the logs too")),
              Story.turnInterrupts(parent),
              Story.turnStarts(parent, "Check the logs too"),
            ]),
        Story.projection(parent, ({ runs, subagents }) => {
          assert.isTrue(recorded);
          assert.equal(runs[0]?.status, "completed");
          assert.equal(runs[0]?.checkpointId, checkpointId);
          assert.equal(runs[0]?.delegatedCompletion?.disposition, "open");
          assert.isNull(runs[0]?.delegatedCompletion?.delivery);
          if (followup) {
            assert.isTrue(runs[0]?.delegatedCompletion?.reopenedAfterStop);
            assert.equal(subagents[1]?.runId, runs[0]?.id);
          }
        }),
      );
    },
  );

  it.effect(
    "[PR #15323] holds a restart-cancelled child for its continuation's result before waking the parent",
    () => {
      const parent = Thread.ref("hold-child-parent");
      const child = Thread.ref("hold-child-worker");
      return autoContinueStory(
        Story.runningTurn(parent, "delegate resilient worker"),
        Story.when(Thread.delegate(parent, "deep audit", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /deep audit/),
        Story.emit(Provider.turnCompleted(parent)),

        // Server restarts while child is running -> child continues; parent does NOT prematurely settle it.
        Story.reconcile("startup"),
        Story.turnStarts(child),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "running");
          assert.equal(p.runs.length, 1);
        }),

        // Continuation finishes -> parent wakes with the continuation's result.
        Story.emit(Provider.assistantMessage(child, "RESUMED_AUDIT_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /RESUMED_AUDIT_RESULT/),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect("[PR #15323] settles a restart-cancelled child when continuation is disabled", () => {
    const parent = Thread.ref("no-cont-child-parent");
    const child = Thread.ref("no-cont-child-worker");
    return noContinueStory(
      Story.runningTurn(parent, "delegate worker"),
      Story.when(Thread.delegate(parent, "work", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /work/),
      Story.emit(Provider.turnCompleted(parent)),

      // Restart with continuation disabled cancels child -> child settles and wakes parent.
      Story.reconcile("startup"),
      Story.turnStarts(parent),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, (p) => {
        assert.notEqual(p.subagents[0]?.status, "running");
      }),
    );
  });

  it.effect(
    "[PR #27222] chains continuation across repeated restarts and never duplicates or cancels a completed run",
    () => {
      const t1 = Thread.ref("chained-restart-cont");
      return autoContinueStory(
        Story.runningTurn(t1, "long analysis"),

        // First restart -> continuation #1 starts and is running when a second restart hits.
        Story.reconcile("startup"),
        Story.turnStarts(t1),

        // Second restart -> server chains continuation #2 cleanly and completes.
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        // Shutdown/startup after completion never cancels or duplicates the completed run.
        Story.advance("1 second"),
        Story.reconcile("shutdown"),
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.runs(t1, ["cancelled", "cancelled", "completed"]),
      );
    },
  );
});
