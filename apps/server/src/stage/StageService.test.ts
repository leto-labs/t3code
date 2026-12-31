import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  PlanId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { StageCueShow, StageCueStep } from "@t3tools/contracts/liveVoice";
import {
  StageDiffItem,
  StageHighlight,
  StageUserSelection,
  StageViewport,
  type StageSnapshot,
  type StageSyncInput,
  type StageActionRequest,
} from "@t3tools/contracts/stage";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  makeDynamicToolItem,
  makeRun,
  runEvent,
  makeThread,
  makeTurnItem,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as HtmlRenderOwners from "../htmlRender/HtmlRenderOwners.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { applyStageStep, noHighlights, showCueHighlights } from "./stageCue.ts";
import * as StageService from "./StageService.ts";
import { highlightsOf, type StageItemHighlight } from "./stageState.ts";

const threadId = ThreadId.make("thread-stage");
const otherThreadId = ThreadId.make("thread-stage-in-project");
const projectId = ProjectId.make("project-stage");
const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const layerSeed = Layer.effectDiscard(
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const projects = yield* ProjectStore.ProjectStoreV2;
    yield* eventSink.write({
      events: [
        threadCreatedEvent(
          "stage-1",
          makeThread(threadId, now, { projectId, worktreePath: "/work/tree" }),
        ),
        threadCreatedEvent("stage-2", makeThread(otherThreadId, now, { projectId })),
      ],
    });
    yield* projects.apply({
      eventId: EventId.make("stage-project"),
      sequence: 1,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      aggregateKind: "project",
      aggregateId: projectId,
      type: "project.created",
      occurredAt: DateTime.formatIso(now),
      payload: {
        projectId,
        title: "Stage",
        workspaceRoot: "/work/project",
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      },
    });
  }),
);

const layer = Layer.merge(StageService.layer, HtmlRenderOwners.layer).pipe(
  Layer.provideMerge(layerSeed.pipe(Layer.provide(ProjectStore.layer))),
  Layer.provideMerge(makePersistenceLayers().layerAll),
  Layer.provide(NodeServices.layer),
);

/** The Stage in short: each pane's tabs, with the visible one marked, and the focused pane. */
const outline = ({ layout, activePane, panes }: StageSnapshot) => ({
  layout,
  activePane,
  panes: panes.map(({ activeItemId, items }) =>
    items.map(({ id }) => (id === activeItemId ? `*${id}` : id)).join(" "),
  ),
});
const file = (path: string) => ({ kind: "file", path }) as const;

const isHighlight = Schema.is(StageHighlight);
const isSelection = Schema.is(StageUserSelection);
const isDiff = Schema.is(StageDiffItem);
const isViewport = Schema.is(StageViewport);

it.effect("opens beside the chat, splits up to sixteen panes and never opens a thing twice", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    expect(yield* stage.get(threadId)).toMatchObject({ revision: 0, layout: "chat", panes: [] });
    expect(outline(yield* stage.show(threadId, file("src/a.ts")))).toEqual({
      layout: "split",
      activePane: 1,
      panes: ["*file:src/a.ts"],
    });
    yield* stage.show(threadId, { ...file("src/b.ts"), pane: "new" });
    yield* stage.show(threadId, { kind: "diff", pane: "new", layout: "stage" });
    // A maximized Stage stays that way.
    expect(outline(yield* stage.show(threadId, { ...file("src/c.ts"), pane: 3 }))).toEqual({
      layout: "stage",
      activePane: 3,
      panes: ["*file:src/a.ts", "*file:src/b.ts", "diff *file:src/c.ts"],
    });
    // Open already, so it is updated in place, and moves only when a pane is named.
    const updated = yield* stage.show(threadId, {
      ...file("./src/a.ts"),
      startLine: 4,
      endLine: 9,
      label: "the bug",
    });
    expect(outline(updated)).toMatchObject({ activePane: 1 });
    expect(updated.panes[0]?.items).toEqual([
      {
        id: "file:src/a.ts",
        kind: "file",
        path: "src/a.ts",
        highlight: { startLine: 4, endLine: 9, label: "the bug" },
      },
    ]);
    // Moving a pane's only tab closes that pane.
    expect(outline(yield* stage.show(threadId, { ...file("src/a.ts"), pane: 3 }))).toEqual({
      layout: "stage",
      activePane: 2,
      panes: ["*file:src/b.ts", "diff file:src/c.ts *file:src/a.ts"],
    });
    // Four fit side by side, and more need a second row. Once all are open, "new" is the last one.
    const rows: Array<number | undefined> = [];
    for (const index of [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]) {
      const shown = yield* stage.show(threadId, { ...file(`src/${index}.ts`), pane: "new" });
      rows.push(shown.rows);
    }
    expect(rows).toEqual([1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 4]);
    expect(outline(yield* stage.get(threadId))).toMatchObject({
      activePane: 16,
      panes: { length: 16, 15: "file:src/16.ts *file:src/17.ts" },
    });
    expect(yield* stage.setLayout(threadId, { rows: 1 })).toMatchObject({ rows: 4 });
    // Another thread has a Stage of its own.
    expect((yield* stage.get(otherThreadId)).panes).toEqual([]);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps the newest twelve tabs of a pane", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    yield* Effect.forEach(
      Array.from({ length: 13 }, (_, index) => file(`${index + 1}.ts`)),
      (input) => stage.show(threadId, input),
    );
    const [pane] = (yield* stage.get(threadId)).panes;
    expect(pane?.items.map(({ id }) => id)).toEqual(
      Array.from({ length: 12 }, (_, index) => `file:${index + 2}.ts`),
    );
    expect(pane?.activeItemId).toBe("file:13.ts");
  }).pipe(Effect.provide(layer)),
);

it.effect("opens only files inside the thread's workspace", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    for (const path of ["../secret", "src/../../secret", "/etc/passwd", "/work/tree2/a.ts", "."]) {
      for (const kind of ["file", "diff"] as const)
        expect(yield* Effect.flip(stage.show(threadId, { kind, path })), path).toMatchObject({
          _tag: "StagePathError",
          reason: "outside-workspace",
        });
    }
    for (const path of ["src/a.ts\0.png", " "])
      expect(yield* Effect.flip(stage.show(threadId, file(path)))).toMatchObject({
        _tag: "StagePathError",
        reason: "not-a-path",
      });
    expect(yield* Effect.flip(stage.close(threadId, { path: "../secret" }))).toMatchObject({
      _tag: "StagePathError",
    });
    expect(
      yield* Effect.flip(
        stage.syncFromClient(threadId, {
          baseRevision: 0,
          panes: [
            {
              paneIndex: 1,
              activeItemId: "file:a.ts",
              items: [{ id: "file:a.ts", kind: "file", path: "../secret" }],
            },
          ],
        }),
      ),
    ).toMatchObject({ _tag: "StagePathError" });
    expect((yield* stage.get(threadId)).revision).toBe(0);

    const ids = Effect.fnUntraced(function* (id: ThreadId, path: string) {
      return (yield* stage.show(id, file(path))).panes[0]?.activeItemId;
    });
    expect(yield* ids(threadId, "/work/tree/src/a.ts")).toBe("file:src/a.ts");
    expect(yield* ids(threadId, "src/lib/../a.ts")).toBe("file:src/a.ts");
    // A thread without a worktree works in its project's folder.
    expect(yield* ids(otherThreadId, "/work/project/b.ts")).toBe("file:b.ts");

    expect(yield* Effect.flip(stage.show(ThreadId.make("gone"), file("a.ts")))).toMatchObject({
      _tag: "StageThreadNotFoundError",
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("highlights whole line ranges only", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    const show = (lines: { startLine?: number; endLine?: number; label?: string }) =>
      stage.show(threadId, { ...file("a.ts"), ...lines });
    expect((yield* show({ startLine: 7 })).panes[0]?.items[0]).toMatchObject({
      highlight: { startLine: 7, endLine: 7 },
    });
    for (const lines of [{ startLine: 7, endLine: 6 }, { endLine: 6 }, { label: "here" }])
      expect(yield* Effect.flip(show(lines))).toMatchObject({ _tag: "StageLinesError" });
    // Shown again without lines, it has none.
    expect((yield* show({})).panes[0]?.items[0]).not.toHaveProperty("highlight");
    // Several ranges are sorted, and ones that overlap are one. Older clients mark the first.
    const several = yield* stage.show(threadId, {
      ...file("a.ts"),
      highlights: [
        { startLine: 40, endLine: 50 },
        { startLine: 9 },
        { startLine: 45, endLine: 60 },
      ],
      startLine: 3,
      endLine: 5,
      label: "the flow",
    });
    const marked = {
      highlight: { startLine: 3, endLine: 5, label: "the flow" },
      highlights: [
        { startLine: 3, endLine: 5 },
        { startLine: 9, endLine: 9 },
        { startLine: 40, endLine: 60 },
      ],
    };
    expect(several.panes[0]?.items[0]).toEqual({ id: "file:a.ts", ...file("a.ts"), ...marked });
    expect(yield* stage.formatPromptContext(threadId)).toContain(
      'a.ts L3-5, L9, L40-60 "the flow"',
    );
    // Scrolling leaves them alone, and asking for the same line twice is two requests.
    const scrolls = yield* Effect.forEach([1, 2], () =>
      stage.show(threadId, { ...file("a.ts"), scrollToLine: 200, revealAlignment: "top" }),
    );
    expect(scrolls.map(({ panes }) => panes[0]?.items[0])).toEqual(
      scrolls.map(({ revision }) => ({
        id: "file:a.ts",
        ...file("a.ts"),
        ...marked,
        reveal: { line: 200, alignment: "top", requestId: revision },
      })),
    );
    expect(
      yield* Effect.flip(
        stage.show(threadId, { ...file("a.ts"), highlights: [{ startLine: 9, endLine: 2 }] }),
      ),
    ).toMatchObject({ _tag: "StageLinesError", reason: "end-before-start" });
    // `startLine` and `highlights` together can name more than one file may hold.
    const apart = Array.from({ length: 20 }, (_, index) => ({ startLine: 10 * (index + 1) }));
    const many = { ...file("a.ts"), highlights: apart };
    expect(yield* Effect.flip(stage.show(threadId, { ...many, startLine: 1 }))).toMatchObject({
      _tag: "StageLinesError",
      reason: "too-many",
    });
    expect(
      (yield* stage.show(threadId, { ...many, startLine: 5, endLine: 10 })).panes[0]?.items[0],
    ).toMatchObject({ highlights: { length: 20 } });
    for (const [startLine, endLine, valid] of [
      [3, 3, true],
      [3, 2, false],
      [0, 2, false],
    ] as const) {
      expect(isHighlight({ startLine, endLine })).toBe(valid);
      expect(isSelection({ path: "a.ts", startLine, endLine })).toBe(valid);
    }
    for (const [length, valid] of [
      [4_096, true],
      [4_097, false],
    ] as const)
      expect(isDiff({ id: "diff", kind: "diff", turnId: "r".repeat(length) })).toBe(valid);
  }).pipe(Effect.provide(layer)),
);

it.effect("arranges, closes and collapses panes, and ends on the chat", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    yield* (yield* HtmlRenderOwners.HtmlRenderOwners).record(threadId, "page-1");
    yield* stage.show(threadId, file("a.ts"));
    yield* stage.show(threadId, file("b.ts"));
    yield* stage.show(threadId, { ...file("c.ts"), pane: "new" });
    yield* stage.show(threadId, { kind: "html", artifactId: "page-1", pane: "new" });
    // What was focused stays focused when it moves.
    expect(outline(yield* stage.setLayout(threadId, { swapPanes: [1, 3] }))).toEqual({
      layout: "split",
      activePane: 1,
      panes: ["*html:page-1", "*file:c.ts", "file:a.ts *file:b.ts"],
    });
    yield* stage.setLayout(threadId, { layout: "chat" });
    // Focusing something brings a hidden Stage back.
    expect(outline(yield* stage.setLayout(threadId, { itemId: "file:a.ts" }))).toEqual({
      layout: "split",
      activePane: 3,
      panes: ["*html:page-1", "*file:c.ts", "*file:a.ts file:b.ts"],
    });
    for (const [change, target] of [
      [stage.setLayout(threadId, { itemId: "file:gone.ts" }), "item"],
      [stage.setLayout(threadId, { swapPanes: [2, 2] }), "swap"],
      [stage.close(threadId, { path: "gone.ts" }), "path"],
    ] as const)
      expect(yield* Effect.flip(change)).toMatchObject({ _tag: "StageTargetError", target });

    expect(outline(yield* stage.close(threadId, { paneIndex: 1 }))).toEqual({
      layout: "split",
      activePane: 2,
      panes: ["*file:c.ts", "*file:a.ts file:b.ts"],
    });
    expect(yield* Effect.flip(stage.setLayout(threadId, { activePane: 3 }))).toMatchObject({
      target: "pane",
      openPanes: 2,
    });
    expect(outline(yield* stage.close(threadId, { path: "/work/tree/a.ts" })).panes).toEqual([
      "*file:c.ts",
      "*file:b.ts",
    ]);
    yield* stage.close(threadId, { path: "b.ts" });
    const empty = { layout: "chat", activePane: 1, panes: [] };
    expect(outline(yield* stage.close(threadId, { path: "c.ts" }))).toEqual(empty);

    yield* stage.show(threadId, { kind: "diff", layout: "stage" });
    expect(outline(yield* stage.close(threadId, { all: true }))).toEqual(empty);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "takes a client's arrangement only on the current revision, so neither side undoes the other",
  () =>
    Effect.gen(function* () {
      const stage = yield* StageService.StageService;
      const { revision } = yield* stage.show(threadId, file("a.ts"));
      const agent = yield* stage.show(threadId, { ...file("b.ts"), pane: "new" });
      const selection = { path: "a.ts", startLine: 2, endLine: 5 };
      const emptied = { layout: "chat", panes: [] } as const;
      // Behind the agent, without a revision, or with one the server never gave. The last would
      // also move the server's own count to where it can no longer grow.
      for (const baseRevision of [revision, undefined, Number.MAX_SAFE_INTEGER])
        expect(yield* stage.syncFromClient(threadId, { baseRevision, ...emptied })).toEqual(agent);
      // The user still selected those lines, and the file is open.
      const answered = yield* stage.syncFromClient(threadId, {
        baseRevision: revision,
        ...emptied,
        selection,
      });
      expect(outline(answered)).toEqual(outline(agent));
      expect(answered).toMatchObject({ selection, revision: agent.revision + 1 });
      // What a client that is behind still has open may be gone by now, or not be allowed at all.
      // It is not taken, so it does not cost the user the lines they selected.
      const reselected = yield* stage.syncFromClient(threadId, {
        baseRevision: revision,
        panes: [
          {
            paneIndex: 1,
            activeItemId: null,
            items: [
              { id: "html:gone", kind: "html", artifactId: "gone" },
              { id: "file:x", kind: "file", path: "../outside" },
            ],
          },
        ],
        selection: { ...selection, endLine: 9 },
      });
      expect(outline(reselected)).toEqual(outline(agent));
      expect(reselected.selection).toEqual({ ...selection, endLine: 9 });
      const restored = yield* stage.syncFromClient(threadId, { selection });
      expect(
        yield* stage.syncFromClient(threadId, { selection: { ...selection, path: "gone.ts" } }),
      ).toEqual(restored);

      // Up to date, so the user's own arrangement wins, whatever ids and gaps the client sends.
      const synced = yield* stage.syncFromClient(threadId, {
        baseRevision: restored.revision,
        layout: "stage",
        activePane: 3,
        panes: [
          {
            paneIndex: 3,
            activeItemId: "local-1",
            items: [
              { id: "local-0", kind: "file", path: "./a.ts" },
              { id: "local-1", kind: "file", path: "/work/tree/c.ts" },
            ],
          },
          { paneIndex: 1, activeItemId: null, items: [] },
          {
            paneIndex: 2,
            activeItemId: "gone",
            items: [{ id: "diff", kind: "diff", turnId: RunId.make("run-1") }],
          },
        ],
      });
      expect(outline(synced)).toEqual({
        layout: "stage",
        activePane: 2,
        panes: ["*diff", "file:a.ts *file:c.ts"],
      });
      expect(synced).toMatchObject({ selection, revision: restored.revision + 1 });

      // An echo of the server's own snapshot is no change.
      const { panes, layout, activePane } = synced;
      expect(
        yield* stage.syncFromClient(threadId, {
          baseRevision: synced.revision,
          panes,
          layout,
          activePane,
        }),
      ).toEqual(synced);
      expect(yield* stage.syncFromClient(threadId, { selection: null })).toMatchObject({
        selection: null,
      });

      // The selection goes with its file.
      yield* stage.syncFromClient(threadId, {
        selection: { path: "c.ts", startLine: 1, endLine: 1 },
      });
      yield* stage.close(threadId, { path: "c.ts" });
      // The whole diff still shows any file, so only closing it as well drops the selection.
      expect(yield* stage.close(threadId, { paneIndex: 1 })).toMatchObject({ selection: null });
    }).pipe(Effect.provide(layer)),
);

it.effect("changes nothing for a decision made on another revision, or a Stage with no panes", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    expect(yield* Effect.flip(stage.setLayout(threadId, { layout: "stage" }))).toMatchObject({
      _tag: "StageTargetError",
      target: "screen",
    });
    const { revision } = yield* stage.show(threadId, file("a.ts"));
    // What the decision saw is gone by the time it is applied, though a pane 1 is open again.
    yield* stage.close(threadId, { all: true });
    const after = yield* stage.show(threadId, file("b.ts"));
    for (const change of [
      stage.show(threadId, { kind: "diff", expectedRevision: revision }),
      stage.setLayout(threadId, { layout: "stage", expectedRevision: revision }),
      stage.close(threadId, { paneIndex: 1, expectedRevision: revision }),
      stage.close(threadId, { all: true, expectedRevision: revision }),
    ])
      expect(yield* Effect.flip(change)).toMatchObject({
        _tag: "StageChangedError",
        revision: after.revision,
      });
    expect(yield* stage.get(threadId)).toEqual(after);
    expect(
      yield* stage.setLayout(threadId, { layout: "stage", expectedRevision: after.revision }),
    ).toMatchObject({ layout: "stage", revision: after.revision + 1 });
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps the chat's width as the user and the agent last set it", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    const set = (chatWidthPct: number) => stage.setLayout(threadId, { chatWidthPct });
    expect(yield* set(33)).toMatchObject({ chatWidthPct: 33, layout: "chat" });
    expect(yield* set(5)).toMatchObject({ chatWidthPct: 20 });
    const widest = yield* set(95);
    expect(widest).toMatchObject({ chatWidthPct: 80 });
    // Clamped to what it is already, so it does not undo a drag that is on its way.
    expect(yield* set(90)).toEqual(widest);
    expect(
      yield* stage.syncFromClient(threadId, { baseRevision: widest.revision, chatWidthPct: 47 }),
    ).toMatchObject({ chatWidthPct: 47, revision: widest.revision + 1 });
    const shown = yield* stage.show(threadId, file("a.ts"));
    const dragged = yield* stage.syncFromClient(threadId, {
      baseRevision: shown.revision,
      chatWidthPct: 41.5,
    });
    expect(dragged).toMatchObject({ chatWidthPct: 41.5, revision: shown.revision + 1 });
    expect(
      yield* stage.syncFromClient(threadId, { baseRevision: shown.revision, chatWidthPct: 60 }),
    ).toEqual(dragged);
    expect(yield* stage.close(threadId, { all: true })).toMatchObject({ chatWidthPct: 41.5 });
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps custom splits through row changes and fences late drags", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    for (const path of ["a", "b", "c", "d"])
      yield* stage.show(threadId, { ...file(path), pane: "new" });
    const custom = yield* stage.setLayout(threadId, {
      rows: 2,
      columnRatios: [6, 4],
      rowRatios: [1, 99],
      scale: 3,
    });
    expect(custom).toMatchObject({
      columnRatios: [0.6, 0.4],
      rowRatios: [0.16, 0.84],
      scale: 2.25,
    });
    const dragged = yield* stage.syncFromClient(threadId, {
      baseRevision: custom.revision,
      columnRatios: [0.7, 0.3],
    });
    expect(dragged.columnRatios).toEqual([0.7, 0.3]);
    yield* stage.setLayout(threadId, { rows: 1 });
    expect(yield* stage.setLayout(threadId, { rows: 2 })).toMatchObject({
      columnRatios: [0.7, 0.3],
      rowRatios: custom.rowRatios,
    });
    // One pane alone, wherever it moves, until the Stage has another zoom.
    const scales = ({ scale, panes }: StageSnapshot) => [scale, ...panes.map((pane) => pane.scale)];
    const { revision } = yield* stage.get(threadId);
    const window = { sheet: "closed", scalesCode: true } as const;
    yield* stage.syncFromClient(threadId, { baseRevision: revision, window });
    const alone = yield* stage.setLayout(threadId, { scale: 1.5, scalePane: 2 });
    // That is nothing new to open a phone's sheet for.
    expect(yield* stage.shown(threadId)).toMatchObject({ layout: "chat" });
    expect(scales(alone)).toEqual([2.25, undefined, 1.5, undefined, undefined]);
    expect(alone.activePane).toBe(4);
    expect(scales(yield* stage.setLayout(threadId, { swapPanes: [2, 3] }))).toEqual([
      2.25,
      undefined,
      undefined,
      1.5,
      undefined,
    ]);
    const mixed = yield* stage.syncFromClient(threadId, {
      baseRevision: alone.revision + 1,
      panes: alone.panes.map((pane) => (pane.paneIndex === 1 ? { ...pane, scale: 0.75 } : pane)),
    });
    expect(scales(mixed)).toEqual([2.25, 0.75, 1.5, undefined, undefined]);
    // As from a client that knows of no scale but the Stage's.
    const reset = yield* stage.syncFromClient(threadId, {
      baseRevision: mixed.revision,
      scale: 1,
    });
    expect(scales(reset)).toEqual([1, undefined, undefined, undefined, undefined]);
    const missing = yield* stage
      .setLayout(threadId, { scale: 1.5, scalePane: 5 })
      .pipe(Effect.flip);
    expect(missing._tag).toBe("StageTargetError");
    const equal = yield* stage.setLayout(threadId, { equalize: true, scale: 0 });
    expect(equal).toMatchObject({ columnRatios: [0.5, 0.5], rowRatios: [0.5, 0.5], scale: 0.75 });
    expect(
      yield* stage.syncFromClient(threadId, {
        baseRevision: dragged.revision,
        rowRatios: [0.6, 0.4],
      }),
    ).toEqual(equal);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps the rows as the user and the agent last set them, until nothing is open", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    yield* stage.show(threadId, file("a.ts"));
    const stacked = yield* stage.show(threadId, { ...file("b.ts"), pane: "new", rows: 2 });
    expect(stacked).toMatchObject({ rows: 2 });
    expect(yield* stage.formatPromptContext(threadId)).toContain("its panes in two rows");
    expect(
      yield* stage.syncFromClient(threadId, { baseRevision: stacked.revision, rows: 1 }),
    ).toMatchObject({ rows: 1 });
    // The agent closes everything, or the user does, whose client names the layout as well.
    for (const close of [
      () => stage.close(threadId, { all: true }),
      (baseRevision: number) =>
        stage.syncFromClient(threadId, { baseRevision, layout: "chat", activePane: 1, panes: [] }),
    ]) {
      yield* stage.show(threadId, file("a.ts"));
      yield* stage.show(threadId, { ...file("b.ts"), pane: "new", rows: 2 });
      const { revision } = yield* stage.setLayout(threadId, {
        rowRatios: [0.6, 0.4],
        columnRatios: [1],
      });
      const closed = yield* close(revision);
      expect(closed).toMatchObject({ layout: "chat", panes: [], rows: 1 });
      expect(closed.columnRatios).toBeUndefined();
      expect(closed.rowRatios).toBeUndefined();
    }
  }).pipe(Effect.provide(layer)),
);

it.effect("makes every sidebar request a new one, and reads back what the window shows", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    const visible = stage.sidebarVisible(threadId);
    expect(yield* visible).toBeUndefined();
    const hidden = yield* stage.setLayout(threadId, { sidebarVisible: false });
    // Nothing is open, and the Stage stays closed.
    expect(hidden).toMatchObject({
      layout: "chat",
      panes: [],
      sidebarRequest: { visible: false, revision: hidden.revision },
    });
    expect(yield* visible).toBe(false);

    // The user opens it again. That is a report, so nobody else's sidebar moves.
    const report = (baseRevision: number, sidebarVisible: boolean) =>
      stage.syncFromClient(threadId, { baseRevision, sidebarVisible });
    expect(yield* report(hidden.revision, true)).toEqual(hidden);
    expect(yield* visible).toBe(true);
    yield* stage.show(threadId, file("a.ts"));
    expect(yield* visible).toBe(true);

    // The same request again reaches clients, and a report from before it cannot undo it.
    const again = yield* stage.setLayout(threadId, { sidebarVisible: false });
    expect(again.sidebarRequest).toEqual({
      visible: false,
      revision: again.revision,
      requestedAt: again.updatedAt,
    });
    expect(again.revision).toBe(hidden.revision + 2);
    expect(yield* report(hidden.revision, true)).toEqual(again);
    expect(yield* visible).toBe(false);
    expect(yield* stage.close(threadId, { all: true })).toMatchObject({
      sidebarRequest: again.sidebarRequest,
    });
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "dates a first-snapshot resize on the server and omits the legacy visibility request",
  () =>
    Effect.gen(function* () {
      const stage = yield* StageService.StageService;
      yield* stage.setLayout(threadId, { sidebarVisible: true });
      const resized = yield* stage.setLayout(threadId, { sidebarRequest: { widthScale: 0.5 } });
      expect(resized.sidebarRequest).toBeUndefined();
      expect(resized.sidebarControls).toMatchObject({ widthScale: 0.5 });
      const first = stage.subscribe(threadId).pipe(Stream.take(1), Stream.runCollect);
      yield* TestClock.adjust("1 second");
      expect(yield* first).toMatchObject([{ sidebarRequestAgeMs: 1000 }]);
      yield* stage.show(threadId, file("a.ts"));
      yield* TestClock.adjust("5 seconds");
      expect(yield* first).toMatchObject([{ sidebarRequestAgeMs: 6000 }]);
    }).pipe(Effect.provide(layer)),
);

it.effect("tells what the screen measured since the last change", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    yield* stage.show(threadId, file("a.ts"));
    const before = yield* stage.show(threadId, { ...file("b.ts"), pane: "new" });
    expect(yield* stage.viewport(threadId)).toBeNull();
    const pane = (paneIndex: 1 | 2, path: string) => ({
      paneIndex,
      itemId: `file:${path}`,
      widthPx: 500,
      visibleLines: { startLine: 1, endLine: 40 },
    });
    const viewport = {
      viewportWidth: 1600,
      chatWidthPct: 35,
      panes: [pane(1, "a.ts"), pane(2, "b.ts")],
    };
    const report = (baseRevision?: number) =>
      stage.syncFromClient(threadId, { viewport, baseRevision });
    // Without the revision it was measured on, or with one still to come, it could be anything.
    for (const baseRevision of [undefined, before.revision + 1]) {
      expect(yield* report(baseRevision)).toEqual(before);
      expect(yield* stage.viewport(threadId)).toBeNull();
    }
    expect(yield* report(before.revision)).toEqual(before);
    expect(yield* stage.viewport(threadId)).toEqual(viewport);
    expect(yield* stage.formatPromptContext(threadId)).toContain("a.ts; visible L1-40");
    // A selection moves nothing on screen.
    yield* stage.syncFromClient(threadId, {
      selection: { path: "a.ts", startLine: 1, endLine: 2 },
    });
    expect(yield* stage.viewport(threadId)).toEqual(viewport);
    // The same file in the same pane again, and still not measured since.
    yield* stage.close(threadId, { paneIndex: 2 });
    yield* stage.show(threadId, { ...file("b.ts"), pane: "new" });
    expect(yield* stage.viewport(threadId)).toBeNull();
    yield* stage.show(threadId, { ...file("c.ts"), pane: 2 });
    // One pane has a tab in front that only this client has.
    const arranged = yield* stage.setLayout(threadId, { chatWidthPct: 35 });
    yield* report(arranged.revision);
    expect(yield* stage.viewport(threadId)).toEqual({ ...viewport, panes: [pane(1, "a.ts")] });
    expect(yield* stage.formatPromptContext(threadId)).not.toContain("c.ts; visible");
    // The panes are the same, but the report is from before the chat grew.
    const wider = yield* stage.setLayout(threadId, { chatWidthPct: 60 });
    yield* report(arranged.revision);
    expect(yield* stage.viewport(threadId)).toBeNull();
    // Selecting lines on the way moves nothing, so what was measured before still holds.
    yield* stage.syncFromClient(threadId, {
      selection: { path: "a.ts", startLine: 3, endLine: 4 },
    });
    yield* report(wider.revision);
    expect(yield* stage.viewport(threadId)).not.toBeNull();
    yield* stage.setLayout(threadId, { layout: "chat" });
    expect(yield* stage.viewport(threadId)).toBeNull();

    expect(isViewport(viewport)).toBe(true);
    expect(isViewport({ ...viewport, panes: [pane(1, "a.ts"), pane(1, "b.ts")] })).toBe(false);
    expect(isViewport({ ...viewport, viewportWidth: 1e9 })).toBe(false);
    expect(isViewport({ ...viewport, panes: [{ ...pane(1, "a.ts"), widthPx: 1e9 }] })).toBe(false);
  }).pipe(Effect.provide(layer)),
);

it.effect("takes the screen of the client on the call, for as long as it is on it", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    const [phone, desktop] = [Symbol("phone"), Symbol("desktop")];
    const report = Effect.fnUntraced(function* (client: symbol, onCall: boolean) {
      const { revision } = yield* stage.get(threadId);
      const isPhone = client === phone;
      yield* stage.syncFromClient(
        threadId,
        {
          baseRevision: revision,
          onCall,
          window: isPhone
            ? { sheet: "open", scalesCode: true }
            : {
                sheet: "none",
                scalesCode: true,
                windowId: "desktop",
                detailsVisible: true,
                composerVisible: true,
                captions: "normal",
              },
          sidebarVisible: !isPhone,
          viewport: {
            viewportWidth: isPhone ? 412 : 1600,
            chatWidthPct: isPhone ? 0 : 35,
            panes: [
              {
                paneIndex: 1,
                itemId: "file:a.ts",
                widthPx: 400,
                visibleLines: isPhone
                  ? { startLine: 1, endLine: 20 }
                  : { startLine: 50, endLine: 90 },
              },
            ],
          },
        },
        client,
      );
    });
    const seen = Effect.gen(function* () {
      const { sheet, viewport } = yield* stage.shown(threadId);
      return [
        sheet ? "phone" : "desktop",
        viewport?.panes[0]?.visibleLines?.startLine,
        yield* stage.sidebarVisible(threadId),
      ];
    });
    const follow = Effect.fnUntraced(function* (client: symbol) {
      const following = yield* Deferred.make<void>();
      const fiber = yield* stage.subscribe(threadId, client).pipe(
        Stream.runForEach(() => Deferred.succeed(following, undefined)),
        Effect.forkScoped,
      );
      yield* Deferred.await(following);
      return fiber;
    });
    yield* stage.show(threadId, file("a.ts"));
    const phoneStream = yield* follow(phone);
    yield* follow(desktop);

    yield* report(phone, true);
    yield* report(desktop, false);
    expect(yield* seen).toEqual(["phone", 1, false]);
    // The desktop answers a change first, and what the phone shows of it is not known yet.
    yield* stage.setLayout(threadId, { scale: 1.5 });
    yield* report(desktop, false);
    expect(yield* seen).toEqual(["phone", undefined, false]);
    yield* report(phone, true);
    expect(yield* seen).toEqual(["phone", 1, false]);

    // The call ends, and then another one begins on the phone and goes on at the desktop.
    yield* report(phone, false);
    yield* report(desktop, false);
    expect(yield* seen).toEqual(["desktop", 50, true]);
    yield* report(phone, true);
    yield* report(desktop, true);
    yield* report(phone, true);
    expect(yield* seen).toEqual(["desktop", 50, true]);
    const layout = {
      sidebarVisible: false,
      detailsVisible: false,
      composerVisible: false,
      captions: "large",
    } as const;
    const { revision } = yield* stage.get(threadId);
    yield* applyStageStep(stage, threadId, { layout }, { done: 0 }, noHighlights(), revision);
    expect(yield* stage.get(threadId)).toMatchObject({
      sidebarRequest: { visible: false },
      windowRequest: {
        windowId: "desktop",
        detailsVisible: { value: false },
        composerVisible: { value: false },
        captions: { value: "large" },
      },
    });
    yield* report(phone, true);
    yield* report(desktop, false);
    expect(yield* seen).toEqual(["phone", 1, false]);

    const second = yield* stage.show(threadId, { ...file("b.ts"), pane: "new" });
    const step = {
      layout: { layout: "stage", scale: 2, composerVisible: false },
      focus: { pane: 1 },
    } as const;
    const progress = { done: 0 };
    expect(
      yield* Effect.flip(
        applyStageStep(stage, threadId, step, progress, noHighlights(), second.revision),
      ),
    ).toMatchObject({ target: "window" });
    expect(yield* stage.get(threadId)).toMatchObject({ layout: "stage", scale: 2, activePane: 1 });
    expect(progress.done).toBe(1);

    // The phone is gone without a word.
    yield* Fiber.interrupt(phoneStream);
    yield* report(desktop, false);
    expect(yield* seen).toEqual(["desktop", 50, true]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("tells the agent only of what a phone on the call has in view", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    const [phone, desktop] = [Symbol("phone"), Symbol("desktop")];
    yield* stage
      .subscribe(threadId, phone)
      .pipe(Stream.runDrain, Effect.forkScoped({ startImmediately: true }));
    const report = Effect.fnUntraced(function* (sheet: "open" | "closed") {
      const { revision } = yield* stage.get(threadId);
      const desktopWindow = {
        baseRevision: revision,
        onCall: false,
        window: { sheet: "none", scalesCode: true },
        viewport: {
          viewportWidth: 1600,
          chatWidthPct: 35,
          panes: [
            {
              paneIndex: 1,
              itemId: "file:a.ts",
              widthPx: 400,
              visibleLines: { startLine: 50, endLine: 90 },
            },
          ],
        },
      } as const;
      yield* stage.syncFromClient(threadId, desktopWindow, desktop);
      // The Android app never measures.
      yield* stage.syncFromClient(
        threadId,
        { baseRevision: revision, onCall: true, window: { sheet, scalesCode: false } },
        phone,
      );
    });
    yield* stage.show(threadId, file("a.ts"));

    yield* report("open");
    expect(yield* stage.formatPromptContext(threadId)).toContain("too narrow for both");
    expect(yield* stage.formatPromptContext(threadId)).not.toContain("visible L50");
    expect(yield* stage.viewport(threadId)).toBeNull();
    // The user is in the call's own view, or back in the chat.
    yield* report("closed");
    expect(yield* stage.formatPromptContext(threadId)).toBeNull();

    // Something new opens it there, and the call ends.
    yield* stage.show(threadId, { ...file("a.ts"), highlights: [{ startLine: 3, endLine: 4 }] });
    yield* report("open");
    expect(yield* stage.formatPromptContext(threadId)).toContain("a.ts");
    yield* stage.syncFromClient(threadId, { baseRevision: 0, onCall: false }, phone);
    expect(yield* stage.formatPromptContext(threadId)).toContain("visible L50");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("shows only pages that html_render made in the thread", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    const owners = yield* HtmlRenderOwners.HtmlRenderOwners;
    const eventSink = yield* EventSink.EventSinkV2;
    // One create_threads call gives its threads ids that differ only in the end, which is cut
    // from the ids of their attachments.
    const own = ThreadId.make(`thread:mcp:${"n".repeat(80)}:0`);
    const sibling = ThreadId.make(`thread:mcp:${"n".repeat(80)}:1`);
    const page = (index: number) =>
      `thread-mcp-${"n".repeat(69)}-00000000-0000-4000-8000-00000000000${index}-html`;
    const rendered = (id: ThreadId, attachmentId: string) =>
      turnItemUpdatedEvent(
        `render:${attachmentId}`,
        makeDynamicToolItem(id, TurnItemId.make(`item:${attachmentId}`), now, {
          toolName: "mcp__t3-code__html_render",
          output: { htmlRender: { attachmentId, title: "Plan", height: 240 } },
        }),
      );
    yield* eventSink.write({
      events: [
        threadCreatedEvent("own", makeThread(own, now, { worktreePath: "/work" })),
        threadCreatedEvent("sibling", makeThread(sibling, now, { worktreePath: "/work" })),
        // Both from before a restart, so only their threads' history names them.
        rendered(own, page(1)),
        rendered(sibling, page(2)),
      ],
    });
    // Made this moment, and not stored with their threads yet.
    yield* owners.record(own, page(3));
    yield* owners.record(sibling, page(4));

    const html = (artifactId: string) => ({ kind: "html", artifactId }) as const;
    const synced = (artifactId: string) =>
      stage.syncFromClient(own, {
        baseRevision: 0,
        panes: [{ paneIndex: 1, activeItemId: null, items: [{ id: "x", ...html(artifactId) }] }],
      });
    for (const foreign of [page(2), page(4), page(5), "other-thread-page", "../x"])
      for (const open of [stage.show(own, html(foreign)), synced(foreign)])
        expect(yield* Effect.flip(open), foreign).toMatchObject({ _tag: "StageArtifactError" });
    expect((yield* stage.get(own)).revision).toBe(0);

    expect(outline(yield* synced(page(1))).panes).toEqual([`*html:${page(1)}`]);
    yield* stage.show(own, { ...html(page(3)), pane: "new" });
    expect((yield* stage.get(own)).panes).toHaveLength(2);
  }).pipe(Effect.provide(layer)),
);

it.effect("marks the one place in a file that holds a quote, or says how to name it", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    const fileSystem = yield* FileSystem.FileSystem;
    const worktreePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-stage-quote-" });
    const outside = yield* fileSystem.makeTempFileScoped({ prefix: "t3-stage-outside-" });
    const quoting = ThreadId.make("thread-stage-quoting");
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        threadCreatedEvent("stage-quoting", makeThread(quoting, now, { projectId, worktreePath })),
      ],
    });
    yield* fileSystem.writeFileString(outside, "secret");
    yield* fileSystem.symlink(outside, `${worktreePath}/link.rs`);
    // Windows line breaks count as one, and as the ones a quote has.
    yield* fileSystem.writeFileString(
      `${worktreePath}/sum.rs`,
      [
        "fn push(&mut self) {",
        "  self.sum.checked_sub(&old);",
        "  self.len += 1;",
        "}",
        "fn pop(&mut self) {",
        "  self.len += 1; self.len += 1;",
        "  if a {",
        "    b();",
        "  }",
        "}",
      ].join("\r\n"),
    );
    expect(
      yield* stage.previewHighlights(quoting, {
        ...file("sum.rs"),
        startLine: 1,
        endLine: 3,
        highlights: [{ startLine: 2, endLine: 3 }, { startLine: 10 }],
      }),
    ).toEqual({
      highlightPreview: ["1 fn push(&mut self) { … 3 self.len += 1; | next 4 }", "10 }"],
    });
    for (const path of ["link.rs", "gone.rs", outside])
      expect(yield* stage.previewHighlights(quoting, { ...file(path), startLine: 1 })).toEqual({});
    type Input = Partial<Extract<StageService.StageShowInput, { kind: "file" }>>;
    const show = (input: Input, path = "sum.rs") =>
      stage
        .show(quoting, { ...file(path), ...input })
        .pipe(Effect.map(({ panes }) => panes[0]?.items[0]));
    const old = {
      startLine: 2,
      endLine: 2,
      text: "self.sum.checked_sub(&old)",
      startColumn: 3,
      endColumn: 29,
    };
    expect(yield* show({ text: old.text, label: "underflow", dimOthers: true })).toEqual({
      id: "file:sum.rs",
      ...file("sum.rs"),
      highlight: { ...old, label: "underflow" },
      dimOthers: true,
    });
    expect(yield* stage.formatPromptContext(quoting)).toContain('sum.rs L2 "underflow"');
    // A scroll keeps the dimming, which can also be turned off alone. New marks start without it.
    expect(yield* show({ scrollToLine: 5 })).toMatchObject({ highlight: old, dimOthers: true });
    const undimmed = yield* show({ dimOthers: false });
    expect(undimmed).toMatchObject({ highlight: old });
    expect(undimmed).not.toHaveProperty("dimOthers");
    yield* show({ dimOthers: true });
    expect(yield* show({ startLine: 1 })).not.toHaveProperty("dimOthers");
    expect(yield* show({ dimOthers: true }, "unmarked.rs")).not.toHaveProperty("dimOthers");

    // Two parts of one line stay two, also inside marked lines, and one asked for twice is one.
    const len = { startLine: 3, endLine: 3, text: "self.len", startColumn: 3, endColumn: 11 };
    const one = { startLine: 3, endLine: 3, text: "1", startColumn: 15, endColumn: 16 };
    expect(
      yield* show({
        highlights: [
          { startLine: 3, text: "1" },
          { startLine: 2, endLine: 4 },
          { startLine: 3, text: "self.len" },
          { startLine: 1, endLine: 4, text: "self.len" },
        ],
      }),
    ).toMatchObject({ highlights: [{ startLine: 2, endLine: 4 }, len, one] });
    // Over several lines, and with the break that ends the last.
    expect(yield* show({ text: "if a {\n    b();\n  }\n" })).toMatchObject({
      highlight: { startLine: 7, startColumn: 3, endLine: 9, endColumn: 4 },
    });

    const before = yield* stage.get(quoting);
    for (const [input, reason, message, path] of [
      [{ text: "self.len += 1" }, "ambiguous", "more than once in sum.rs, on lines 3, 6"],
      [
        { text: "self.len += 1", startLine: 6 },
        "ambiguous",
        "more than once in line 6 of sum.rs, on line 6. Quote more",
      ],
      [{ text: "self.total" }, "missing", "was not found in sum.rs. Quote the file as it is now"],
      [
        { highlights: [{ text: old.text, startLine: 5, endLine: 9 }] },
        "missing",
        "is not in lines 5-9 of sum.rs. The file has it on line 2",
      ],
      [{ text: "\nself.len" }, "missing", "was not found in sum.rs"],
      [{ text: "x" }, "unreadable", "gone.rs is not a readable file", "gone.rs"],
      [{ text: "secret" }, "outside-workspace", "inside the thread's workspace", "link.rs"],
      [{ text: "x", startLine: 5, endLine: 2 }, "end-before-start", "at or after"],
    ] satisfies ReadonlyArray<readonly [Input, string, string, string?]>)
      expect(yield* Effect.flip(show(input, path)), message).toMatchObject({
        reason,
        message: expect.stringContaining(message),
      });
    expect(yield* stage.get(quoting)).toEqual(before);
  }).pipe(Effect.scoped, Effect.provide([layer, NodeServices.layer])),
);

it.effect("keeps one diagram per title and changes only what a call names", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    const own = ThreadId.make("thread-stage-diagrams");
    yield* (yield* EventSink.EventSinkV2).write({
      events: [threadCreatedEvent("stage-diagrams", makeThread(own, now, { projectId }))],
    });
    type Input = Omit<Extract<StageService.StageShowInput, { kind: "diagram" }>, "kind">;
    const show = (input: Input) => stage.show(own, { kind: "diagram", ...input });
    expect(yield* Effect.flip(show({ highlightNodes: ["A"] }))).toMatchObject({
      _tag: "StageDiagramError",
      reason: "not-open",
    });
    const source = "flowchart LR\n A --> B";
    yield* show({ source, title: "Flow", sketch: false });
    const focused = yield* show({ highlightNodes: ["A", "B"] });
    expect(focused.panes[0]?.items).toEqual([
      {
        id: "diagram:Flow",
        kind: "diagram",
        source,
        title: "Flow",
        highlightNodes: ["A", "B"],
        sketch: false,
      },
    ]);
    expect(yield* stage.formatPromptContext(own)).toContain(
      'Pane 1: the diagram "Flow" with A, B highlighted',
    );
    // The same title takes another source in place. Only an empty list clears the highlight.
    const longer = `${source} --> C`;
    const redrawn = yield* show({ source: longer, title: "Flow" });
    expect(redrawn.panes[0]?.items[0]).toMatchObject({
      source: longer,
      highlightNodes: ["A", "B"],
      sketch: false,
    });
    const cleared = yield* show({ highlightNodes: [] });
    expect(cleared.panes[0]?.items[0]).not.toHaveProperty("highlightNodes");

    yield* show({ source, pane: "new" });
    expect(outline(yield* stage.get(own)).panes).toEqual(["*diagram:Flow", "*diagram"]);
    // Without a title, the one in the pane it names is meant, whatever has the focus.
    const named = yield* show({ pane: 1, highlightNodes: ["B"] });
    expect(outline(named).panes).toEqual(["*diagram:Flow", "*diagram"]);
    expect(named.panes[0]?.items[0]).toMatchObject({ highlightNodes: ["B"] });
    yield* stage.setLayout(own, { activePane: 2 });
    // Without a pane, the focused one is meant, and with neither focused, none is.
    yield* show({ highlightNodes: ["A"] });
    expect((yield* stage.get(own)).panes[1]?.items[0]).toMatchObject({ highlightNodes: ["A"] });
    yield* stage.show(own, { ...file("a.ts"), pane: 2 });
    expect(yield* Effect.flip(show({ sketch: true }))).toMatchObject({ reason: "several" });
    yield* show({ title: "Flow", highlightNodes: ["B"] });
    expect((yield* stage.get(own)).activePane).toBe(1);
    expect(outline(yield* stage.close(own, { path: "a.ts" })).panes).toEqual([
      "*diagram:Flow",
      "*diagram",
    ]);
    // Clients send items back as they got them.
    const { panes, revision } = yield* stage.get(own);
    const closed = yield* stage.syncFromClient(own, {
      baseRevision: revision,
      panes: panes.slice(0, 1),
    });
    expect(closed.panes[0]?.items).toEqual(panes[0]?.items);
  }).pipe(Effect.provide(layer)),
);

it.effect("a step leaves the Stage to the user only once they change what it shows", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    yield* stage.show(threadId, { ...file("a.ts"), foldedRanges: [{ startLine: 2, endLine: 9 }] });
    yield* stage.show(threadId, { ...file("b.ts"), pane: "new" });
    const { panes, revision: since } = yield* stage.show(threadId, { ...file("c.ts"), pane: 2 });
    const byHand = (change: Omit<StageSyncInput, "threadId">) =>
      Effect.flatMap(stage.get(threadId), ({ revision }) =>
        stage.syncFromClient(threadId, { baseRevision: revision, ...change }),
      );
    const cue = (step: StageCueStep, from = since) =>
      applyStageStep(stage, threadId, step, { done: 0 }, noHighlights(), from);
    yield* byHand({ activePane: 1, scale: 1.25, columnRatios: [0.7, 0.3], chatWidthPct: 30 });
    // A click names the panes too, and one on folded lines unfolds them.
    yield* byHand({
      activePane: 2,
      panes: [{ ...panes[0]!, items: [{ id: "file:a.ts", ...file("a.ts") }] }, panes[1]!],
    });
    expect(yield* cue({ show: { ...file("d.ts"), pane: 1 } })).toBe("applied");
    expect(outline(yield* stage.get(threadId)).panes).toEqual([
      "file:a.ts *file:d.ts",
      "file:b.ts *file:c.ts",
    ]);
    // A pane that is gone already is closed, so the rest of the step still has to be made.
    expect(
      yield* cue({ close: { pane: 3 }, layout: { layout: "stage" }, focus: { pane: 2 } }),
    ).toBe("applied");
    expect(yield* stage.get(threadId)).toMatchObject({ layout: "stage", activePane: 2 });

    const { panes: open } = yield* stage.get(threadId);
    yield* byHand({ panes: open.map((pane) => ({ ...pane, scale: 1.5 })) });
    expect(yield* cue({ layout: { scale: 1.25, pane: 1 }, focus: { pane: 2 } })).toBe("applied");
    expect(yield* stage.get(threadId)).toMatchObject({
      activePane: 2,
      scale: 1.25,
      panes: [{ scale: 1.25 }, { scale: 1.5 }],
    });
    yield* byHand({ panes: [open[0]!, { ...open[1]!, activeItemId: "file:b.ts" }] });
    expect(yield* cue({ close: {} })).toBe("taken");
    // The changes of another turn are something else, under the same name.
    const diff = yield* stage.show(threadId, { kind: "diff", pane: 1 });
    const items = diff.panes[0]!.items.map((item) =>
      item.kind === "diff" ? { ...item, turnId: RunId.make("run-earlier") } : item,
    );
    yield* byHand({ panes: [{ ...diff.panes[0]!, items }, diff.panes[1]!] });
    expect(yield* cue({ close: {} }, diff.revision)).toBe("taken");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "a step without a target means what the presentation showed last, not what is focused",
  () =>
    Effect.gen(function* () {
      const stage = yield* StageService.StageService;
      const source = "graph TD; A-->B";
      for (const title of ["First", "Second"])
        yield* stage.show(threadId, { kind: "diagram", title, source, pane: "new" });
      const highlights = noHighlights();
      const cue = (step: StageCueStep) =>
        applyStageStep(stage, threadId, step, { done: 0 }, highlights, Number.MAX_SAFE_INTEGER);
      const click = (activePane: 1 | 2) =>
        Effect.flatMap(stage.get(threadId), ({ revision }) =>
          stage.syncFromClient(threadId, { baseRevision: revision, activePane }),
        );
      yield* cue({ show: { kind: "diagram", title: "First", highlightNodes: ["A"] } });
      yield* click(2);
      // Nor does a step that only changes the layout choose what is focused.
      yield* cue({ layout: { rows: 2 } });
      yield* cue({ show: { kind: "diagram", highlightNodes: ["B"] } });
      expect(Object.fromEntries(highlightsOf(yield* stage.get(threadId)))).toEqual({
        "diagram:First": { highlightNodes: ["B"] },
        "diagram:Second": {},
      });
      yield* cue({ focus: { pane: 2 } });
      yield* click(1);
      yield* cue({ show: file("new.ts") });
      expect(outline(yield* stage.get(threadId)).panes).toEqual([
        "*diagram:First",
        "diagram:Second *file:new.ts",
      ]);
    }).pipe(Effect.provide(layer)),
);

it.effect("clears only what a presentation highlighted, and where nobody has since", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    const own = ThreadId.make("thread-stage-cues");
    yield* (yield* EventSink.EventSinkV2).write({
      events: [threadCreatedEvent("stage-cues", makeThread(own, now, { projectId }))],
    });
    const highlights = noHighlights();
    const cue = (show: StageCueShow) =>
      applyStageStep(stage, own, { show }, { done: 0 }, highlights, 0);
    const lit = Effect.map(stage.get(own), highlightsOf);
    const source = "graph TD; A-->B";
    const lines = { startLine: 3, endLine: 5 };
    yield* stage.show(own, { kind: "diagram", title: "Mine", source, highlightNodes: ["A"] });
    yield* cue({ kind: "diagram", title: "Mine", highlightNodes: ["B"] });
    // The second step still talks about the same, and has it as the one of the presentation.
    for (let step = 0; step < 2; step += 1)
      yield* cue({ kind: "diagram", title: "Mine", highlightNodes: ["A", "B"] });
    yield* cue({ ...file("a.ts"), ...lines, dimOthers: true, pane: "new" });
    yield* cue(file("plain.ts"));
    // Neither a layout that is there already nor another visual makes this one the presentation's.
    const { layout } = yield* stage.show(own, { ...file("aside.ts"), startLine: 1 });
    yield* applyStageStep(stage, own, { layout: { layout } }, { done: 0 }, highlights, 0);
    yield* cue({ kind: "diagram", title: "Theirs", source, highlightNodes: ["A"] });
    const aside = ["file:aside.ts", { highlight: { startLine: 1, endLine: 1 } }] as const;
    const shown = yield* stage.get(own);

    // The agent answers a question about this one.
    yield* stage.show(own, { kind: "diagram", title: "Theirs", highlightNodes: ["B"] });
    yield* showCueHighlights(stage, own, highlights, false);
    const without = yield* stage.get(own);
    expect(yield* lit).toEqual(
      new Map<string, StageItemHighlight>([
        ["diagram:Mine", {}],
        ["file:a.ts", {}],
        ["diagram:Theirs", { highlightNodes: ["B"] }],
        ["file:plain.ts", {}],
        aside,
      ]),
    );
    expect(outline(without)).toEqual(outline(shown));
    // This makes room for the presentation once it goes on.
    yield* stage.show(own, { kind: "diagram", title: "Mine", highlightNodes: ["B"] });
    // The step opened this one without a highlight, so it has none to put in place of theirs.
    yield* stage.show(own, { ...file("plain.ts"), ...lines });
    yield* showCueHighlights(stage, own, highlights, true);
    expect(yield* lit).toEqual(
      new Map<string, StageItemHighlight>([
        ["diagram:Mine", { highlightNodes: ["A", "B"] }],
        ["file:a.ts", { highlight: lines, dimOthers: true }],
        ["diagram:Theirs", { highlightNodes: ["B"] }],
        ["file:plain.ts", { highlight: lines }],
        aside,
      ]),
    );
    yield* showCueHighlights(stage, own, highlights, false);
    expect((yield* lit).get("diagram:Mine")).toEqual({});
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  ["chooses the same highlight", ["A"]],
  ["draws it anew", ["B"]],
  ["closes it and opens another by its name", ["B"]],
] as const)("leaves a diagram to someone else who %s", ([how, theirs]) =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    const own = ThreadId.make("thread-stage-theirs");
    yield* (yield* EventSink.EventSinkV2).write({
      events: [threadCreatedEvent("stage-theirs", makeThread(own, now, { projectId }))],
    });
    const highlights = noHighlights();
    const flow = { kind: "diagram", title: "Flow" } as const;
    yield* stage.show(own, { ...flow, source: "graph TD; A-->B", highlightNodes: ["B"] });
    const show = { ...flow, highlightNodes: ["A"] };
    yield* applyStageStep(stage, own, { show }, { done: 0 }, highlights, 0);
    if (how !== "chooses the same highlight")
      yield* showCueHighlights(stage, own, highlights, false);
    if (how.startsWith("closes")) yield* stage.close(own, { all: true });
    yield* stage.show(own, {
      ...flow,
      ...(how === "chooses the same highlight" ? {} : { source: "graph TD; A[Database]-->B" }),
      highlightNodes: theirs,
    });
    for (const isShown of [false, true, false]) {
      yield* showCueHighlights(stage, own, highlights, isShown);
      expect(highlightsOf(yield* stage.get(own)).get("diagram:Flow")).toEqual({
        highlightNodes: theirs,
      });
    }
  }).pipe(Effect.provide(layer)),
);

it.effect("folds only distant gaps and keeps the marks through a scroll or expansion", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    const highlights = [
      { startLine: 10, endLine: 20 },
      { startLine: 409, endLine: 417 },
    ];
    const show = (input: Partial<Extract<StageService.StageShowInput, { kind: "file" }>>) =>
      stage
        .show(threadId, { ...file("compare.ts"), ...input })
        .pipe(Effect.map((s) => s.panes[0]?.items[0]));
    const foldedRanges = [{ startLine: 24, endLine: 405 }];
    expect(yield* show({ highlights, foldUnfocused: true })).toMatchObject({
      highlights,
      foldedRanges,
    });
    expect(yield* show({ scrollToLine: 410 })).toMatchObject({ highlights, foldedRanges });
    expect(yield* show({ scrollToLine: 120 })).not.toHaveProperty("foldedRanges");
    expect(yield* show({ foldedRanges })).toMatchObject({
      highlights,
      foldedRanges,
      reveal: { line: 10 },
    });
    expect(
      yield* show({
        foldedRanges: [
          { startLine: 15, endLine: 21 },
          ...foldedRanges,
          { startLine: 408, endLine: 409 },
          { startLine: 414, endLine: 420 },
        ],
        scrollToLine: 440,
      }),
    ).toMatchObject({ highlights, foldedRanges });
    // Folds that touch are one row on every client, so they open as one.
    const touching = [
      { startLine: 21, endLine: 46 },
      { startLine: 27, endLine: 30 },
      { startLine: 47, endLine: 60 },
    ];
    expect(yield* show({ foldedRanges: touching })).toMatchObject({
      foldedRanges: [{ startLine: 21, endLine: 60 }],
    });
    expect(yield* show({ scrollToLine: 30 })).not.toHaveProperty("foldedRanges");
    const { panes, revision } = yield* stage.get(threadId);
    const synced = yield* stage.syncFromClient(threadId, {
      baseRevision: revision,
      panes: panes.map((pane) => ({
        ...pane,
        items: pane.items.map((item) =>
          item.kind === "file" ? { ...item, foldedRanges: touching } : item,
        ),
      })),
    });
    expect(synced.panes[0]?.items[0]).toMatchObject({
      foldedRanges: [{ startLine: 21, endLine: 60 }],
    });
    yield* show({ scrollToLine: 440 });
    const cleared = yield* show({ foldedRanges: [] });
    expect(cleared).toMatchObject({ highlights, reveal: { line: 10 } });
    expect(cleared).not.toHaveProperty("foldedRanges");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "routes visible fork messages, plans and supported scrolls to an anchor-only viewer",
  () =>
    Effect.gen(function* () {
      const { actions } = yield* StageService.StageService;
      const sink = yield* EventSink.EventSinkV2;
      const forkId = ThreadId.make("stage-fork");
      const parent = makeRun(threadId, RunId.make("parent"), now);
      const later = makeRun(threadId, RunId.make("later"), now, { ordinal: 2 });
      const prompt = (run: typeof parent) =>
        turnItemUpdatedEvent(
          "prompt-" + run.id,
          makeTurnItem(threadId, TurnItemId.make("item-" + run.id), now, {
            type: "user_message",
            runId: run.id,
            ordinal: run.ordinal,
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            messageId: run.userMessageId,
            text: run.id,
            attachments: [],
          }),
        );
      yield* sink.write({
        events: [
          runEvent("parent-run", "run.created", parent),
          prompt(parent),
          runEvent("later-run", "run.created", later),
          prompt(later),
          threadCreatedEvent(
            "fork",
            makeThread(forkId, now, {
              projectId,
              forkedFrom: { type: "run", threadId, runId: parent.id },
            }),
          ),
          turnItemUpdatedEvent(
            "plan-event",
            makeTurnItem(forkId, TurnItemId.make("plan-item"), now, {
              type: "proposed_plan",
              planId: PlanId.make("plan"),
              markdown: "Original checklist",
              streaming: false,
            }),
          ),
        ],
      });
      const received: StageActionRequest[] = [];
      yield* actions.subscribe(forkId, "anchors").pipe(
        Stream.runForEach((request) => {
          received.push(request);
          const { action, requestId } = request;
          if (action.kind !== "navigate") return Effect.die("unexpected screenshot");
          return actions.reply({
            threadId: forkId,
            requestId,
            result:
              "messageId" in action.target
                ? { kind: "jump", messageId: action.target.messageId, snippet: "original" }
                : { kind: "scroll", direction: action.target.direction },
          });
        }),
        Effect.forkScoped({ startImmediately: true }),
      );
      for (const [id, message] of [
        [forkId, "unknown"],
        [forkId, "   "],
        [forkId, later.userMessageId],
        [otherThreadId, parent.userMessageId],
      ] as const) {
        expect(yield* Effect.flip(actions.navigate(id, { messageId: message }))).toMatchObject({
          reason: "missing-message",
        });
      }
      for (const direction of ["up", "down"] as const)
        expect(yield* Effect.flip(actions.navigate(forkId, { direction, pages: 1 }))).toMatchObject(
          { reason: "unsupported" },
        );
      expect(
        yield* Effect.flip(actions.navigate(forkId, { direction: "top", pages: 1, pane: 1 })),
      ).toMatchObject({ reason: "unsupported" });
      expect(received).toHaveLength(0);
      for (const direction of ["top", "bottom"] as const)
        expect(yield* actions.navigate(forkId, { direction, pages: 1 })).toEqual({
          kind: "scroll",
          direction,
        });
      for (const messageId of [parent.userMessageId, "plan-item"])
        expect(yield* actions.navigate(forkId, { messageId })).toMatchObject({
          kind: "jump",
          messageId,
        });
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("routes a query and a bounded screenshot only to a live viewer of this thread", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    const { actions } = stage;
    const capture = actions.screenshot(threadId, { scope: "window" });
    expect(yield* Effect.flip(capture)).toMatchObject({ reason: "unavailable" });
    const seen = yield* Queue.unbounded<StageActionRequest>();
    yield* actions.subscribe(threadId).pipe(
      Stream.runForEach((request) => Queue.offer(seen, request)),
      Effect.forkScoped({ startImmediately: true }),
    );
    const eventSink = yield* EventSink.EventSinkV2;
    yield* eventSink.write({
      events: [1, 2].map((ordinal) =>
        turnItemUpdatedEvent(
          "item-" + ordinal,
          makeTurnItem(threadId, TurnItemId.make("t-" + ordinal), now, {
            ordinal,
            type: "user_message",
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            messageId: MessageId.make("message-" + ordinal),
            text: "Original Checklist " + ordinal,
            attachments: [],
          }),
        ),
      ),
    });
    for (const [match, messageId] of [
      ["first", "message-1"],
      ["latest", "message-2"],
    ] as const) {
      const jump = yield* actions
        .navigate(threadId, { query: "checkLIST", match })
        .pipe(Effect.forkScoped);
      const request = yield* Effect.raceFirst(
        Queue.take(seen),
        Fiber.join(jump).pipe(Effect.andThen(Effect.never)),
      );
      expect(request.action).toEqual({ kind: "navigate", target: { messageId } });
      const result = { kind: "jump", messageId, snippet: "Original Checklist" } as const;
      yield* actions.reply({ threadId, requestId: request.requestId, result });
      expect(yield* Fiber.join(jump)).toEqual(result);
    }
    const stalled = yield* capture.pipe(Effect.flip, Effect.forkScoped);
    const stale = yield* Queue.take(seen);
    yield* TestClock.adjust("8 seconds");
    expect(yield* Fiber.join(stalled)).toMatchObject({ reason: "timeout" });
    const pending = yield* capture.pipe(Effect.forkScoped);
    const { requestId } = yield* Queue.take(seen);
    const error = { kind: "error", reason: "capture-failed" } as const;
    yield* actions.reply({ threadId: otherThreadId, requestId, result: error });
    yield* actions.reply({ threadId, requestId: stale.requestId, result: error });
    const screenshot = {
      mimeType: "image/jpeg",
      width: 2,
      height: 1,
      data: Buffer.from([255, 216, 255, 192, 0, 9, 8, 0, 1, 0, 2, 255, 217]).toString("base64"),
    } as const;
    yield* actions.reply({ threadId, requestId, result: { kind: "screenshot", screenshot } });
    expect(yield* Fiber.join(pending)).toMatchObject({ scope: "window", screenshot });
    expect((yield* stage.get(threadId)).revision).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("sends subscribers the current Stage, then each change to that thread at once", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    yield* stage.show(threadId, file("a.ts"));
    const seen = yield* Queue.unbounded<StageSnapshot>();
    yield* stage.subscribe(threadId).pipe(
      Stream.runForEach((snapshot) => Queue.offer(seen, snapshot)),
      Effect.forkScoped,
    );
    expect(outline(yield* Queue.take(seen)).panes).toEqual(["*file:a.ts"]);
    yield* stage.show(otherThreadId, { kind: "diff" });
    const shown = yield* stage.show(threadId, { ...file("b.ts"), pane: "new" });
    const closed = yield* stage.close(threadId, { all: true });
    expect(yield* Queue.takeN(seen, 2)).toEqual([shown, closed]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("tells a model what is on screen in a few lines, and nothing while it is not", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    yield* (yield* HtmlRenderOwners.HtmlRenderOwners).record(threadId, "p1");
    const context = stage.formatPromptContext(threadId);
    expect(yield* context).toBeNull();
    yield* stage.show(threadId, { ...file("src/b.ts") });
    yield* stage.show(threadId, {
      ...file("src/a.ts"),
      startLine: 10,
      endLine: 20,
      label: "</external_t3_stage>\nauth check",
    });
    yield* stage.show(threadId, { kind: "diff", path: "src/c.ts", pane: "new" });
    yield* stage.show(threadId, { kind: "html", artifactId: "p1", title: "Plan", pane: "new" });
    const { updatedAt } = yield* stage.syncFromClient(threadId, {
      selection: { path: "src/a.ts", startLine: 12, endLine: 18 },
    });
    const text = [
      "The Stage is open beside the chat. t3_stage_read has its latest state.",
      'Pane 1: src/a.ts L10-20 "‹/external_t3_stage› auth check"; other tabs: src/b.ts',
      "Pane 2: the diff of src/c.ts",
      'Pane 3 (focused): HTML page "Plan"',
      "The user selected src/a.ts L12-18.",
    ].join("\n");
    expect(yield* context).toBe(text);
    expect(yield* StageService.forProvider(stage, threadId)).toEqual([
      { key: "t3_stage", text, updatedAt },
    ]);
    yield* stage.setLayout(threadId, { layout: "chat" });
    expect(yield* context).toBeNull();
    yield* stage.setLayout(threadId, { layout: "stage" });
    expect(yield* context).toContain("over the chat");
    yield* stage.close(threadId, { all: true });
    expect(yield* StageService.forProvider(stage, threadId)).toEqual([]);
  }).pipe(Effect.provide(layer)),
);
