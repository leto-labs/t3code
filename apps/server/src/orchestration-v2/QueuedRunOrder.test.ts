import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { planInteractiveQueueInsertion, queuedRunsInDeliveryOrder } from "./QueuedRunOrder.ts";

const at = (time: string) => DateTime.makeUnsafe(`2026-01-01T${time}Z`);
const delegatedCompletion = {
  generation: 1,
  parentRunId: "run:parent",
  taskIds: ["task:child"],
};
const notification = {
  source: { kind: "background_task" },
  outcome: "updated",
  summary: "Background activity updated",
};

describe("queued run delivery order", () => {
  it.each([
    ["completions", { delegatedCompletion }],
    ["wake notifications", { notification }],
  ])("delivers %s and queued messages in request order, keeping manual queue order", (_, kind) => {
    const projection = {
      messages: [
        { id: "message:old" },
        { id: "message:moved" },
        { id: "message:earlier-automatic", ...kind },
        { id: "message:later-automatic", ...kind },
      ],
      runs: [
        {
          id: "run:old",
          ordinal: 3,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:old",
        },
        {
          id: "run:moved",
          ordinal: 4,
          queuePosition: 1,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:moved",
        },
        {
          id: "run:earlier-automatic",
          ordinal: 2,
          queuePosition: 3,
          requestedAt: at("09:59:00"),
          status: "queued",
          userMessageId: "message:earlier-automatic",
        },
        {
          id: "run:later-automatic",
          ordinal: 5,
          queuePosition: 4,
          requestedAt: at("10:03:00"),
          status: "queued",
          userMessageId: "message:later-automatic",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:earlier-automatic",
      "run:moved",
      "run:old",
      "run:later-automatic",
    ]);
  });

  it("keeps manual queue order for queued messages when history holds automatic ones", () => {
    const projection = {
      messages: [
        { id: "message:delivered-wake", notification },
        { id: "message:first" },
        { id: "message:moved" },
      ],
      runs: [
        {
          id: "run:delivered-wake",
          ordinal: 1,
          requestedAt: at("09:00:00"),
          status: "completed",
          userMessageId: "message:delivered-wake",
        },
        {
          id: "run:first",
          ordinal: 2,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:first",
        },
        {
          id: "run:moved",
          ordinal: 3,
          queuePosition: 1,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:moved",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:moved",
      "run:first",
    ]);
  });

  it("keeps request order for a wake saved behind a later completion", () => {
    // Positions an older server saved after moving the message to the end of the queue: it put
    // completions first and counted the wake as a message.
    const projection = {
      messages: [
        { id: "message:wake", notification },
        { id: "message:user" },
        { id: "message:completion", delegatedCompletion },
      ],
      runs: [
        {
          id: "run:wake",
          ordinal: 1,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:wake",
        },
        {
          id: "run:user",
          ordinal: 2,
          queuePosition: 3,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:user",
        },
        {
          id: "run:completion",
          ordinal: 3,
          queuePosition: 1,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:completion",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:wake",
      "run:user",
      "run:completion",
    ]);
  });

  it("keeps a requeued wake ahead of the later wakes it was placed before", () => {
    const projection = {
      messages: [
        { id: "message:requeued", notification },
        { id: "message:waiting", notification },
      ],
      runs: [
        {
          id: "run:waiting",
          ordinal: 1,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:waiting",
        },
        {
          id: "run:requeued",
          ordinal: 2,
          queuePosition: 1,
          requestedAt: at("10:05:00"),
          status: "queued",
          userMessageId: "message:requeued",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:requeued",
      "run:waiting",
    ]);
  });

  it("inserts an interactive run ahead of queued scheduled runs while keeping interactive FIFO", () => {
    const projection = {
      messages: [
        { id: "message:interactive-1" },
        { id: "message:sched-1", scheduledTaskId: "scheduled-task:1" },
        { id: "message:sched-2", scheduledTaskId: "scheduled-task:2" },
        { id: "message:completion", delegatedCompletion },
        { id: "message:wake", notification },
      ],
      runs: [
        {
          id: "run:interactive-1",
          ordinal: 2,
          queuePosition: 1,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:interactive-1",
        },
        {
          id: "run:sched-1",
          ordinal: 3,
          queuePosition: 2,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:sched-1",
        },
        {
          id: "run:sched-2",
          ordinal: 4,
          queuePosition: 3,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:sched-2",
        },
        {
          id: "run:completion",
          ordinal: 5,
          queuePosition: 2,
          requestedAt: at("10:02:30"),
          status: "queued",
          userMessageId: "message:completion",
        },
        {
          id: "run:wake",
          ordinal: 6,
          queuePosition: 3,
          requestedAt: at("10:02:40"),
          status: "queued",
          userMessageId: "message:wake",
        },
      ],
    } as never;

    const insertion = planInteractiveQueueInsertion(projection, at("10:03:00"));
    expect(insertion?.queuePosition).toBe(2);
    expect(insertion?.positionUpdates).toEqual(
      new Map([
        ["run:sched-1", 3],
        ["run:sched-2", 4],
      ]),
    );
  });

  it("keeps protected runs ahead when their positions tie with the insertion point", () => {
    const projection = {
      messages: [
        { id: "message:interactive" },
        { id: "message:aged", scheduledTaskId: "scheduled-task:aged" },
        { id: "message:fresh-1", scheduledTaskId: "scheduled-task:fresh-1" },
        { id: "message:fresh-2", scheduledTaskId: "scheduled-task:fresh-2" },
        { id: "message:completion", delegatedCompletion },
        { id: "message:wake", notification },
      ],
      runs: (
        [
          ["fresh-2", 4, "10:18:00"],
          ["interactive", 1, "10:01:00"],
          ["aged", 2, "10:00:00"],
          ["fresh-1", 3, "10:17:00"],
          ["completion", 5, "10:18:00"],
          ["wake", 6, "10:19:00"],
        ] as const
      ).map(([name, ordinal, time]) => ({
        id: `run:${name}`,
        ordinal,
        queuePosition: 2,
        requestedAt: at(time),
        status: "queued",
        userMessageId: `message:${name}`,
      })),
    } as never;

    expect(planInteractiveQueueInsertion(projection, at("10:20:00"))).toEqual({
      queuePosition: 3,
      positionUpdates: new Map([
        ["run:fresh-1", 4],
        ["run:fresh-2", 5],
      ]),
    });
  });

  it("respects a scheduled run manually reordered ahead of an interactive run", () => {
    const projection = {
      messages: [
        { id: "message:sched-1", scheduledTaskId: "scheduled-task:1" },
        { id: "message:interactive-1" },
      ],
      runs: [
        {
          id: "run:sched-1",
          ordinal: 3,
          queuePosition: 1,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:sched-1",
        },
        {
          id: "run:interactive-1",
          ordinal: 2,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:interactive-1",
        },
      ],
    } as never;

    expect(planInteractiveQueueInsertion(projection, at("10:02:00"))).toBeUndefined();
  });

  it("protects scheduled runs waiting past the starvation guard from further jumps", () => {
    const projection = {
      messages: [
        { id: "message:sched-old", scheduledTaskId: "scheduled-task:1" },
        { id: "message:sched-fresh", scheduledTaskId: "scheduled-task:2" },
      ],
      runs: [
        {
          id: "run:sched-old",
          ordinal: 2,
          queuePosition: 1,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:sched-old",
        },
        {
          id: "run:sched-fresh",
          ordinal: 3,
          queuePosition: 2,
          requestedAt: at("10:08:00"),
          status: "queued",
          userMessageId: "message:sched-fresh",
        },
      ],
    } as never;

    expect(planInteractiveQueueInsertion(projection, at("10:10:00"))?.queuePosition).toBe(2);
  });

  it("does not jump ahead of a protected scheduled run placed behind a fresher scheduled run", () => {
    const projection = {
      messages: [
        { id: "message:sched-fresh", scheduledTaskId: "scheduled-task:2" },
        { id: "message:sched-old", scheduledTaskId: "scheduled-task:1" },
      ],
      runs: [
        {
          id: "run:sched-fresh",
          ordinal: 3,
          queuePosition: 1,
          requestedAt: at("10:08:00"),
          status: "queued",
          userMessageId: "message:sched-fresh",
        },
        {
          id: "run:sched-old",
          ordinal: 2,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:sched-old",
        },
      ],
    } as never;

    expect(planInteractiveQueueInsertion(projection, at("10:11:00"))).toBeUndefined();
  });
});
