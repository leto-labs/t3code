import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { StageSnapshot, StageSyncInput, StageViewport } from "@t3tools/contracts/stage";
import { expect, it, vi } from "vite-plus/test";

import { createStageWindowControls, settleStagePanes } from "./stage.ts";
import { createStageSyncManager } from "./sync.ts";
import { createStageViewportReporter } from "./viewport.ts";

const thread = { threadId: ThreadId.make("stage-thread") };
const stage: StageSnapshot = {
  ...thread,
  revision: 8,
  updatedAt: "2026-01-01T00:00:00.000Z",
  layout: "split",
  activePane: 1,
  panes: [
    {
      paneIndex: 1,
      activeItemId: "file:readme.md",
      items: [{ id: "file:readme.md", kind: "file", path: "readme.md" }],
    },
  ],
  selection: null,
};

it("accepts a restarted subscription and ignores a late answer from the previous one", async () => {
  vi.useFakeTimers();
  const reply = Promise.withResolvers<StageSnapshot>();
  const sync = vi
    .fn<(input: StageSyncInput) => Promise<StageSnapshot>>()
    .mockReturnValue(reply.promise);
  const channel = createStageSyncManager(thread, sync, async () => stage);
  try {
    channel.receive(thread, stage);
    channel.update({ layout: "stage" });
    await vi.runOnlyPendingTimersAsync();
    expect(sync).toHaveBeenCalledExactlyOnceWith({ ...thread, layout: "stage", baseRevision: 8 });

    const restarted = { ...stage, revision: 0, layout: "chat", panes: [] } as const;
    channel.receive({ ...thread }, restarted);
    reply.resolve({ ...stage, revision: 9, layout: "stage" });
    await reply.promise;
    expect(channel.getSnapshot()).toEqual(restarted);
  } finally {
    channel.dispose();
    vi.useRealTimers();
  }
});

it("keeps the agent's layout and sends a pending line selection against the new revision", async () => {
  vi.useFakeTimers();
  const reply = Promise.withResolvers<StageSnapshot>();
  const sync = vi
    .fn<(input: StageSyncInput) => Promise<StageSnapshot>>()
    .mockReturnValue(reply.promise);
  const channel = createStageSyncManager(thread, sync, async () => stage);
  try {
    channel.receive(thread, stage);
    channel.update({ layout: "chat", rowRatios: [0.55, 0.45], columnRatios: [0.6, 0.4] });
    const selection = { path: "readme.md", startLine: 3, endLine: 5 };
    channel.update({ selection });
    const agent = {
      ...stage,
      revision: 9,
      layout: "stage",
      columnRatios: [0.4, 0.6],
      scale: 2,
    } as const;
    channel.receive(thread, agent);
    await vi.runOnlyPendingTimersAsync();
    expect(sync).toHaveBeenCalledExactlyOnceWith({ ...thread, selection, baseRevision: 9 });
    reply.resolve({ ...agent, revision: 10, selection });
    await reply.promise;
    expect(channel.getSnapshot()).toMatchObject({ layout: "stage", selection, revision: 10 });
  } finally {
    channel.dispose();
    vi.useRealTimers();
  }
});

it("keeps a local dismissal offline and reconciles on the next subscription", async () => {
  vi.useFakeTimers();
  const sync = vi.fn(async (_input: StageSyncInput) => null);
  const read = vi.fn(async () => stage);
  const channel = createStageSyncManager(thread, sync, read);
  try {
    channel.receive(thread, stage);
    channel.update({ layout: "chat" });
    await vi.runOnlyPendingTimersAsync();
    expect(sync).toHaveBeenCalledExactlyOnceWith({ ...thread, layout: "chat", baseRevision: 8 });
    expect(read).not.toHaveBeenCalled();
    expect(channel.getSnapshot()?.layout).toBe("chat");

    channel.receive({ ...thread }, stage);
    expect(channel.getSnapshot()?.layout).toBe("split");
  } finally {
    channel.dispose();
    vi.useRealTimers();
  }
});

it("flushes the last queued edit when the thread closes during an in-flight sync", async () => {
  vi.useFakeTimers();
  const acknowledged = { ...stage, revision: 9, layout: "stage" } as const;
  const reply = Promise.withResolvers<StageSnapshot>();
  const finalRequest = Promise.withResolvers<StageSyncInput>();
  const sync = vi
    .fn<(input: StageSyncInput) => Promise<StageSnapshot>>()
    .mockReturnValueOnce(reply.promise)
    .mockImplementationOnce(async (input) => {
      finalRequest.resolve(input);
      return { ...acknowledged, revision: 10, layout: "chat" };
    });
  const channel = createStageSyncManager(thread, sync, async () => stage);
  try {
    channel.receive(thread, stage);
    channel.update({ layout: "stage" });
    await vi.runOnlyPendingTimersAsync();
    channel.update({ layout: "chat" });
    channel.dispose();
    reply.resolve(acknowledged);
    expect(await finalRequest.promise).toEqual({ ...thread, layout: "chat", baseRevision: 9 });
  } finally {
    channel.dispose();
    vi.useRealTimers();
  }
});

it("keeps a file opened before the server confirms that a stacked Stage was closed", async () => {
  vi.useFakeTimers();
  const reply = Promise.withResolvers<StageSnapshot>();
  const sync = vi
    .fn<(input: StageSyncInput) => Promise<StageSnapshot>>()
    .mockReturnValueOnce(reply.promise)
    .mockReturnValueOnce(new Promise(() => {}));
  const channel = createStageSyncManager(thread, sync, async () => stage);
  try {
    channel.receive(thread, { ...stage, rows: 2, columnRatios: [1], rowRatios: [0.6, 0.4] });
    channel.update(settleStagePanes(channel.getSnapshot()!, [], 1));
    expect(channel.getSnapshot()?.columnRatios).toBeUndefined();
    expect(channel.getSnapshot()?.rowRatios).toBeUndefined();
    await vi.runOnlyPendingTimersAsync();
    const reopened = settleStagePanes({ ...stage, layout: "split" }, stage.panes, 1);
    channel.update(reopened);
    // The server puts an empty Stage back in one row.
    reply.resolve({ ...stage, revision: 9, layout: "chat", panes: [], rows: 1 });
    await reply.promise;
    await vi.runOnlyPendingTimersAsync();
    expect(channel.getSnapshot()).toMatchObject({ ...reopened, rows: 1 });
    expect(sync).toHaveBeenLastCalledWith({ ...thread, ...reopened, baseRevision: 9 });
  } finally {
    channel.dispose();
    vi.useRealTimers();
  }
});

it("applies each new window setting once across skipped snapshots and reloads", () => {
  const window = createStageWindowControls("desk");
  const composer = vi.fn();
  const captions = vi.fn();
  window.bindings.composerVisible = { get: () => true, set: composer };
  window.bindings.captions = { get: () => "off", set: captions };
  expect(window.report()).toMatchObject({ composerVisible: true, captions: "off" });
  const request = {
    windowId: "desk",
    onCall: true,
    revision: 10,
    composerVisible: { value: false, revision: 9 },
    captions: { value: "large", revision: 10 },
  } as const;
  const snapshot = { ...stage, revision: 10, windowRequest: request };
  window.receive(stage, true);
  window.receive(snapshot, true);
  window.receive({ ...snapshot, revision: 11 }, true);
  window.receive(
    {
      ...snapshot,
      revision: 12,
      windowRequest: {
        ...request,
        revision: 12,
        captions: { value: "normal", revision: 12 },
      },
    },
    true,
  );
  expect(composer.mock.calls).toEqual([[false]]);
  expect(captions.mock.calls).toEqual([["large"], ["normal"]]);

  const reload = createStageWindowControls("desk");
  reload.bindings.composerVisible = window.bindings.composerVisible;
  reload.receive(snapshot, true);
  reload.receive({ ...snapshot, revision: 11 }, true);
  const other = createStageWindowControls("other");
  other.bindings.composerVisible = window.bindings.composerVisible;
  other.receive(stage, true);
  other.receive(snapshot, true);
  expect(composer).toHaveBeenCalledOnce();
});

it("reports a viewport once it is still, and not again until it differs or the server drops it", async () => {
  vi.useFakeTimers();
  const viewport = (startLine: number): StageViewport => ({
    viewportWidth: 1600,
    chatWidthPct: 35,
    panes: [
      {
        paneIndex: 1 as const,
        itemId: "file:readme.md",
        widthPx: 900,
        visibleLines: { startLine, endLine: startLine + 30 },
      },
    ],
  });
  let line = 1;
  const measure = vi.fn(() => ({ viewport: viewport(line), sidebarVisible: true }));
  const send = vi.fn(async (_report: unknown, _baseRevision: number) => true);
  const reporter = createStageViewportReporter(send);
  const stop = reporter.follow(measure);
  try {
    reporter.receive({ ...stage, revision: 7 });
    // A scroll that takes 2 s moves the lines all the time.
    for (; line < 21; line++) {
      reporter.changed();
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(measure).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      { viewport: viewport(21), sidebarVisible: true },
      7,
    );

    const sentAfter = async (next: Partial<StageSnapshot>) => {
      reporter.receive({ ...stage, ...next });
      reporter.changed();
      await vi.advanceTimersByTimeAsync(500);
      return send.mock.calls.length;
    };
    expect(await sentAfter({ revision: 8, chatWidthPct: 35 })).toBe(2);

    const selection = { path: "readme.md", startLine: 3, endLine: 5 };
    expect(await sentAfter({ revision: 9, chatWidthPct: 35, selection })).toBe(2);
    expect(await sentAfter({ revision: 10, chatWidthPct: 40 })).toBe(3);
    expect(send).toHaveBeenLastCalledWith({ viewport: viewport(21), sidebarVisible: true }, 10);
    // Changed and changed back between two snapshots, so the server dropped the report.
    expect(await sentAfter({ revision: 12, chatWidthPct: 40 })).toBe(4);
    expect(await sentAfter({ revision: 0 })).toBe(5);

    expect(await sentAfter({ revision: 1, scale: 2 })).toBe(6);
    expect(await sentAfter({ revision: 2, scale: 2, columnRatios: [0.4, 0.6] })).toBe(7);
    expect(
      await sentAfter({
        revision: 3,
        scale: 2,
        columnRatios: [0.4, 0.6],
        sidebarControls: { revision: 3, widthScale: 0.5 },
      }),
    ).toBe(8);

    // A file first paints at 1.2 s, after the width report but within the 1.5 s observation.
    measure.mockReturnValueOnce({
      viewport: {
        ...viewport(1),
        panes: [{ paneIndex: 1, itemId: "file:readme.md", widthPx: 900 }],
      },
      sidebarVisible: true,
    });
    reporter.receive({ ...stage, revision: 4 });
    await vi.advanceTimersByTimeAsync(1200);
    expect(send).toHaveBeenCalledTimes(9);
    reporter.changed();
    await vi.advanceTimersByTimeAsync(299);
    expect(send).toHaveBeenLastCalledWith({ viewport: viewport(21), sidebarVisible: true }, 4);
    stop();
    line = 40;
    reporter.changed();
    await vi.advanceTimersByTimeAsync(500);
    expect(send).toHaveBeenCalledTimes(10);
  } finally {
    vi.useRealTimers();
  }
});
