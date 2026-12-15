import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  buildThreadHierarchy,
  revealThreadHierarchyAncestors,
  threadHierarchyRollupCue,
  threadHierarchyRowIsExpanded,
} from "./threadHierarchy.ts";
import { buildThreadListV2Items, buildThreadListV2ListItems } from "./threadList.ts";

const local = EnvironmentId.make("local");
const peer = EnvironmentId.make("peer");
const now = "2026-06-02T00:00:00.000Z";
const preview = previewThreads({
  environmentId: local,
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(now),
  random: null,
})[0]!.thread;

function thread(
  name: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  const id = ThreadId.make(name);
  return {
    ...preview,
    id,
    title: name,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    runtime: null,
    latestRun: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pinnedAt: null,
    settledOverride: null,
    ...overrides,
  };
}

function managed(
  name: string,
  parent: EnvironmentThreadShell,
  environmentId = parent.environmentId,
) {
  const id = ThreadId.make(name);
  return thread(name, {
    environmentId,
    managedParent: {
      threadId: parent.id,
      title: parent.title,
      ...(parent.environmentId === environmentId ? {} : { environmentId: parent.environmentId }),
    },
    ...(parent.environmentId === environmentId
      ? {
          lineage: {
            relationshipToParent: "subagent",
            parentThreadId: parent.id,
            rootThreadId: parent.id,
          },
        }
      : { lineage: { relationshipToParent: null, parentThreadId: null, rootThreadId: id } }),
  });
}

describe("thread hierarchy", () => {
  it.each([local, peer])("groups an epic and its workers by scoped origin on %s", (host) => {
    const root = thread("root");
    const epic = thread("epic", {
      environmentId: host,
      launchedBy: { threadId: root.id, ...(host === local ? {} : { environmentId: local }) },
    });
    const worker = managed("worker", epic, local);
    const direct = managed("direct", root);
    const unrelated = thread("unrelated", { launchedBy: { threadId: root.id } });
    const duplicate = thread("worker", { environmentId: peer });
    const hierarchy = buildThreadHierarchy([worker, epic, root, direct, unrelated, duplicate]);
    expect(hierarchy.roots).toEqual([root, unrelated, duplicate]);
    expect(hierarchy.rowsByKey.get(`${host}:epic`)).toMatchObject({
      depth: 1,
      parentKey: "local:root",
    });
    expect(hierarchy.rowsByKey.get("local:worker")).toMatchObject({
      depth: 2,
      parentKey: `${host}:epic`,
    });
    expect(hierarchy.rowsByKey.get("local:direct")?.depth).toBe(1);
    expect(hierarchy.rowsByKey.get("peer:worker")?.depth).toBe(0);
  });

  it("counts descendant work, attention and unseen completions, including sealed workers", () => {
    const root = thread("root");
    const epic = thread("epic", { launchedBy: { threadId: root.id } });
    const worker = managed("worker", epic);
    const active = thread("active", {
      ...managed("active", epic),
      runtime: {
        providerInstanceId: preview.providerInstanceId,
        status: "running",
        activeRunId: RunId.make("active"),
        updatedAt: now,
        lastError: null,
        providerName: null,
      },
    });
    const blocked = { ...managed("blocked", epic), hasPendingApprovals: true };
    const sealed = {
      ...managed("sealed", epic),
      delegationSealedAt: now,
      lastVisitedAt: "2026-06-01T00:00:00.000Z",
      latestRun: {
        runId: RunId.make("sealed"),
        status: "completed" as const,
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        assistantMessageId: null,
      },
    };
    const idle = { ...worker, source: { ...worker.source, managedChild: true as const } };
    const archived = { ...managed("archived", epic), archivedAt: now, hasPendingApprovals: true };
    const deleted = { ...managed("deleted", epic), deletedAt: now, hasPendingApprovals: true };
    const hierarchy = buildThreadHierarchy([
      root,
      epic,
      idle,
      active,
      blocked,
      sealed,
      archived,
      deleted,
    ]);
    const rollup = hierarchy.rowsByKey.get("local:root")!.rollup;
    expect(rollup).toEqual({
      blockedCount: 1,
      activeCount: 1,
      unreadCount: 1,
      descendantCount: 5,
      hasBlocked: true,
      hasActive: true,
      hasUnread: true,
    });
    expect(threadHierarchyRollupCue(rollup, mFallback)).toMatchObject({
      kind: "blocked",
      count: 1,
    });
    expect(threadHierarchyRollupCue({ ...rollup, hasBlocked: false }, mFallback)?.kind).toBe(
      "active",
    );
    expect(
      threadHierarchyRollupCue({ ...rollup, hasBlocked: false, hasActive: false }, mFallback)?.kind,
    ).toBe("unread");
    expect(hierarchy.rowsByKey.get("local:sealed")?.depth).toBe(2);
  });

  it("keeps stable orphan roots when their parent is filtered, gone, or disconnected", () => {
    const parent = thread("parent", { environmentId: peer, title: "Parent epic" });
    const worker = { ...managed("worker", parent, local), projectId: ProjectId.make("workers") };
    for (const hierarchy of [
      buildThreadHierarchy([worker]),
      buildThreadHierarchy([parent, worker], { environmentId: local }),
      buildThreadHierarchy([parent, worker], { scopedProjectKeys: new Set(["local:workers"]) }),
      buildThreadHierarchy([{ ...parent, archivedAt: now }, worker]),
      buildThreadHierarchy([parent, worker], { connectedEnvironmentIds: new Set([local]) }),
    ]) {
      expect(hierarchy.rowsByKey.get("local:worker")).toMatchObject({
        depth: 0,
        parentKey: null,
        fallbackParentTitle: "Parent epic",
      });
    }
  });

  it("counts a hidden delegated approval once in each collapsed branch", () => {
    const root = thread("root");
    const epic = thread("epic", {
      launchedBy: { threadId: root.id },
      pendingSubagentRequest: "approval",
    });
    const worker = { ...managed("worker", epic), pendingSubagentRequest: "approval" as const };
    const child = thread("ordinary-child", {
      lineage: {
        relationshipToParent: "subagent",
        parentThreadId: worker.id,
        rootThreadId: epic.id,
      },
      hasPendingApprovals: true,
    });
    const threads = [root, epic, worker, child];
    const hierarchy = buildThreadHierarchy(threads);
    expect(hierarchy.rowsByKey.has("local:ordinary-child")).toBe(false);
    const layout = buildThreadListV2Items({
      threads,
      hierarchy,
      environmentId: null,
      searchQuery: "",
      now,
      settledShelfExpanded: true,
    });
    const rows = (collapsedBranchKey: string) =>
      buildThreadListV2ListItems({
        ...layout,
        pendingTasks: [],
        hierarchy,
        collapsedBranchKeys: new Set([collapsedBranchKey]),
      }).flatMap((row) =>
        row.type === "v2-thread" ? [{ id: row.item.thread.id, cue: row.hierarchy?.cue }] : [],
      );
    expect(rows("local:epic")).toEqual([
      { id: root.id, cue: null },
      { id: epic.id, cue: expect.objectContaining({ kind: "blocked", count: 1 }) },
    ]);
    expect(rows("local:root")).toEqual([
      { id: root.id, cue: expect.objectContaining({ kind: "blocked", count: 1 }) },
    ]);
  });

  it("suppresses the raw parent ID of a legacy cross-host orphan", () => {
    const threadId = ThreadId.make("mcp:launch:missing-parent");
    const worker = thread("remote-worker", {
      managedParent: { threadId, environmentId: peer },
      delegatedFrom: { threadId, environmentId: peer, title: threadId },
    });
    const hierarchy = buildThreadHierarchy([worker]);
    expect(hierarchy.rowsByKey.get("local:remote-worker")).toMatchObject({
      depth: 0,
      fallbackParentTitle: undefined,
    });
  });

  it("breaks cycles and keeps depth overflow reachable without duplicate rows", () => {
    const root = thread("root");
    const child = managed("child", root);
    const grandchild = managed("grandchild", child);
    const overflow = managed("overflow", grandchild);
    const first = thread("first", { managedParent: { threadId: ThreadId.make("second") } });
    const second = managed("second", first);
    const hierarchy = buildThreadHierarchy([
      root,
      child,
      grandchild,
      overflow,
      first,
      second,
      child,
    ]);
    expect(hierarchy.rowsByKey.size).toBe(6);
    expect(hierarchy.rowsByKey.get("local:grandchild")?.depth).toBe(2);
    expect(hierarchy.rowsByKey.get("local:overflow")?.depth).toBe(0);
    expect(hierarchy.rowsByKey.get("local:first")?.depth).toBe(0);
    expect(hierarchy.rowsByKey.get("local:second")?.parentKey).toBe("local:first");
  });

  it("reveals the route through collapsed branches and its settled shelf without changing preferences", () => {
    const root = thread("root", { settledOverride: "settled", settledAt: now });
    const epic = thread("epic", { launchedBy: { threadId: root.id } });
    const worker = managed("worker", epic);
    const threads = [root, epic, worker];
    const hierarchy = buildThreadHierarchy(threads);
    const saved = new Set(["local:root", "local:epic"]);
    const selectedThreadKey = "local:worker";
    const revealed = revealThreadHierarchyAncestors(hierarchy, selectedThreadKey);
    expect([...revealed]).toEqual(["local:epic", "local:root"]);
    const rows = buildThreadListV2ListItems({
      ...buildThreadListV2Items({
        threads,
        hierarchy,
        environmentId: null,
        searchQuery: "",
        now,
        settledShelfExpanded: false,
        selectedThreadKey,
      }),
      pendingTasks: [],
      hierarchy,
      collapsedBranchKeys: saved,
      selectedThreadKey,
    });
    expect(
      rows.flatMap((row) =>
        row.type === "v2-thread" ? [[row.item.thread.id, row.hierarchy?.depth]] : [],
      ),
    ).toEqual([
      ["root", 0],
      ["epic", 1],
      ["worker", 2],
    ]);
    expect([...saved]).toEqual(["local:root", "local:epic"]);
    expect(
      threadHierarchyRowIsExpanded(
        hierarchy.rowsByKey.get("local:root")!,
        saved,
        revealThreadHierarchyAncestors(hierarchy, "local:root"),
      ),
    ).toBe(false);
  });
});
