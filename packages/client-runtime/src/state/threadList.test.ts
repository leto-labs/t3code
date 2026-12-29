import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import { filterVisibleThreadListThreads, partitionThreadList } from "./threadList.ts";

function shell(id: string, snoozedUntil: string | null): EnvironmentThreadShell {
  const thread: Partial<EnvironmentThreadShell> = {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env-a"),
    projectId: ProjectId.make("project-a"),
    title: id,
    updatedAt: "2026-04-10T00:00:00.000Z",
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    snoozedUntil,
  };
  return thread as EnvironmentThreadShell;
}

describe("partitionThreadList", () => {
  it("orders snoozed threads by wake time, missing or invalid wakes first, ties in input order", () => {
    const partition = partitionThreadList({
      threads: [
        shell("late", "2026-04-12T09:00:00.000Z"),
        shell("tie-a", "2026-04-11T09:00:00.000Z"),
        shell("invalid", "not a date"),
        shell("early", "2026-04-10T13:00:00.000Z"),
        shell("tie-b", "2026-04-11T09:00:00.000Z"),
        shell("missing", null),
      ],
      now: "2026-04-10T12:00:00.000Z",
      overrideThread: (thread) => ({ section: "snoozed", thread }),
    });

    expect(partition.snoozedThreads.map((thread) => thread.id)).toEqual([
      "invalid",
      "missing",
      "early",
      "tie-a",
      "tie-b",
      "late",
    ]);
  });
});

describe("partitionThreadList with a call", () => {
  it("lists the thread in one place while its turns start and end", () => {
    const threads = [shell("other", null), shell("called", null), shell("working", null)];
    const list = (working: ReadonlyArray<string>, change: Partial<EnvironmentThreadShell> = {}) => {
      const { activeThreads, pinnedThreads, settledThreads, workingThreads } = partitionThreadList({
        threads: threads.map((thread) =>
          thread.id === "called" ? { ...thread, ...change } : thread,
        ),
        now: "2026-04-10T12:00:00.000Z",
        workingShelfEnabled: true,
        isWorking: (thread) => working.includes(thread.id),
        // Whatever finished last returns to the top.
        inboxReturnAt: (thread) => (thread.id === "other" ? 2 : 1),
        calledThreadKeys: new Set(["env-a:called"]),
      });
      return [pinnedThreads, activeThreads, workingThreads, settledThreads].map((section) =>
        section.map(({ id }) => id),
      );
    };
    const inPlace = [[], ["called", "other"], ["working"], []];
    expect(list(["working"])).toEqual(inPlace);
    expect(list(["working", "called"])).toEqual(inPlace);
    // The first request of a call takes its thread out of Settled.
    expect(list(["working"], { settledOverride: "settled" })).toEqual(inPlace);
    const pinned = { pinnedAt: "2026-04-10T00:00:00.000Z" };
    expect(list(["working", "called"], pinned)).toEqual([["called"], ["other"], ["working"], []]);
  });
});

describe("filterVisibleThreadListThreads", () => {
  it("leaves out delegated tasks that are not pinned, without being told their keys", () => {
    const delegatedFrom = {
      environmentId: EnvironmentId.make("env-b"),
      threadId: ThreadId.make("archived-parent"),
      title: "Archived parent",
    };
    const pinnedAt = "2026-04-10T00:00:00.000Z";
    const threads = [
      shell("orchestrator", null),
      { ...shell("task", null), delegatedFrom },
      { ...shell("pinned-task", null), delegatedFrom, pinnedAt },
    ];
    expect(filterVisibleThreadListThreads(threads).map((thread) => thread.id)).toEqual([
      "orchestrator",
      "pinned-task",
    ]);
  });
});
