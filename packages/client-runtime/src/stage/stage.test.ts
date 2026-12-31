import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  mergeStageFolds,
  type StageFileItem,
  type StageLineRange,
  type StageSnapshot,
} from "@t3tools/contracts/stage";
import { expect, it } from "vite-plus/test";

import { expandStageFold, foldedStageLines, loadedStageFile, opensStage } from "./stage.ts";

const touching = [
  { startLine: 21, endLine: 46 },
  { startLine: 7, endLine: 20 },
  { startLine: 48, endLine: 50 },
];

it("treats folds that touch as the one row they are, wherever they come from", () => {
  expect(mergeStageFolds(touching)).toEqual([
    { startLine: 7, endLine: 46 },
    { startLine: 48, endLine: 50 },
  ]);
  const lines = foldedStageLines(60, touching);
  expect(lines.folds).toHaveLength(2);
  // Lines 1 to 6, the fold, line 47, the other fold.
  expect([5, 6, 7, 8, 9].map(lines.lineAt)).toEqual([6, 7, 47, 48, 51]);
  expect(lines.rowAt(47)).toBe(7);

  const stage = (foldedRanges: readonly StageLineRange[]): StageSnapshot => ({
    threadId: ThreadId.make("folds"),
    revision: 1,
    updatedAt: "2026-01-01T00:00:00.000Z",
    layout: "split",
    activePane: 1,
    panes: [
      {
        paneIndex: 1,
        activeItemId: "file:a.ts",
        items: [{ id: "file:a.ts", kind: "file", path: "a.ts", foldedRanges }],
      },
    ],
    selection: null,
  });
  // Opening the row leaves nothing of it folded, also for a Stage that still has it in two.
  expect(expandStageFold(stage(touching), "a.ts", 7).panes?.[0]?.items).toMatchObject([
    { foldedRanges: [{ startLine: 48, endLine: 50 }] },
  ]);
});

it("marks no loaded line for a highlight past the loaded part of a large file", () => {
  const past = { startLine: 40_000, endLine: 40_010 };
  const part = { lines: ["one", "two", "three"], truncated: true };
  expect(loadedStageFile({ highlight: past }, part)).toEqual({
    marks: [],
    line: null,
    missing: true,
  });
  // What is loaded of a highlight is still marked.
  const across = { startLine: 3, endLine: 9, text: "three\nfour", startColumn: 1, endColumn: 5 };
  expect(loadedStageFile({ highlight: across, highlights: [across, past] }, part)).toMatchObject({
    marks: [{ startLine: 3, endLine: 3, text: "three", endColumn: 6 }],
    line: 3,
    missing: true,
  });

  const inside = { startLine: 2, endLine: 3 };
  expect(loadedStageFile({ highlight: inside }, part)).toEqual({
    marks: [inside],
    line: 2,
    missing: false,
  });
  // The part can end within a line, whose rest is as far away as the lines after it.
  const cut = { lines: ["one", "start"], truncated: true };
  const needle = { startLine: 2, endLine: 2, text: "needle", startColumn: 6, endColumn: 12 };
  expect(loadedStageFile({ highlight: needle }, cut)).toMatchObject({ marks: [], missing: true });
  expect(
    loadedStageFile({ highlight: { ...needle, text: "tneedle", startColumn: 5 } }, cut),
  ).toMatchObject({ marks: [{ text: "t", startColumn: 5, endColumn: 6 }], missing: true });
  expect(
    loadedStageFile({ highlight: { startLine: 2, endLine: 2 } }, { ...cut, lines: ["one", ""] }),
  ).toMatchObject({ marks: [], missing: true });
  const visible = { ...needle, text: "start", startColumn: 1, endColumn: 6 };
  expect(loadedStageFile({ highlight: visible }, cut)).toMatchObject({
    marks: [visible],
    missing: false,
  });
  // Nothing is missing of a file that is loaded whole: the agent was wrong about its length.
  expect(loadedStageFile({ highlight: past }, { ...part, truncated: false })).toMatchObject({
    marks: [],
    missing: false,
  });
});

it("opens a phone's Stage for what is new to look at, and for nothing else", () => {
  const stage = (
    item: Partial<StageFileItem> = {},
    change: Partial<StageSnapshot> = {},
  ): StageSnapshot => ({
    threadId: ThreadId.make("opens"),
    revision: 1,
    updatedAt: "2026-01-01T00:00:00.000Z",
    layout: "split",
    activePane: 1,
    panes: [
      {
        paneIndex: 1,
        activeItemId: "file:a.ts",
        items: [{ id: "file:a.ts", kind: "file", path: "a.ts", ...item }],
      },
    ],
    selection: null,
    ...change,
  });
  const mark = { startLine: 4, endLine: 7 };
  const other = { startLine: 9, endLine: 9 };
  const marked = stage({ highlight: mark, dimOthers: true });
  const closed = { wasOpen: false };

  // A thread that the user opens shows its messages, one that the call moves to what is shown there.
  expect(opensStage(null, stage(), closed)).toBe(false);
  expect(opensStage(null, stage(), { ...closed, isCallArriving: true })).toBe(true);
  expect(opensStage(null, stage({}, { layout: "chat" }), { ...closed, isCallArriving: true })).toBe(
    false,
  );

  // A presentation marks lines as it goes on, and takes its marks away at the end.
  expect(opensStage(stage(), marked, closed)).toBe(true);
  expect(opensStage(marked, stage({ highlight: other }), closed)).toBe(true);
  expect(opensStage(marked, stage(), closed)).toBe(false);
  expect(opensStage(marked, stage(), { wasOpen: true })).toBe(true);
  expect(opensStage(marked, stage({}, { layout: "stage" }), closed)).toBe(true);
});
