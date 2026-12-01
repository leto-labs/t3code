import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { interactivePriorityQueuePosition, queuedRunsInDeliveryOrder } from "./QueuedRunOrder.ts";

const at = (time: string) => DateTime.makeUnsafe(`2026-01-01T${time}Z`);
const delegatedCompletion = {
  generation: 1,
  parentRunId: "run:parent",
  taskIds: ["task:child"],
};

describe("queued run delivery order", () => {
  it("delivers completions and queued messages in request order, keeping manual queue order", () => {
    const projection = {
      messages: [
        { id: "message:old" },
        { id: "message:moved" },
        { id: "message:earlier-completion", delegatedCompletion },
        { id: "message:later-completion", delegatedCompletion },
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
          id: "run:earlier-completion",
          ordinal: 2,
          queuePosition: 3,
          requestedAt: at("09:59:00"),
          status: "queued",
          userMessageId: "message:earlier-completion",
        },
        {
          id: "run:later-completion",
          ordinal: 5,
          queuePosition: 4,
          requestedAt: at("10:03:00"),
          status: "queued",
          userMessageId: "message:later-completion",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:earlier-completion",
      "run:moved",
      "run:old",
      "run:later-completion",
    ]);
  });

  it("inserts an interactive run ahead of queued scheduled runs while keeping interactive FIFO", () => {
    const projection = {
      messages: [
        { id: "message:interactive-1" },
        { id: "message:sched-1", scheduledTaskId: "scheduled-task:1" },
        { id: "message:sched-2", scheduledTaskId: "scheduled-task:2" },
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
      ],
    } as never;

    expect(interactivePriorityQueuePosition(projection, at("10:03:00"))).toBe(2);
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

    expect(interactivePriorityQueuePosition(projection, at("10:02:00"))).toBeUndefined();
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

    expect(interactivePriorityQueuePosition(projection, at("10:11:00"))).toBe(2);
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

    expect(interactivePriorityQueuePosition(projection, at("10:11:00"))).toBeUndefined();
  });
});
