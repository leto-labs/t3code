import {
  STAGE_CHAT_WIDTH_PCT,
  STAGE_MAX_PANE_ITEMS,
  STAGE_MAX_PANES,
  STAGE_MAX_ROWS,
  stageTracks,
  stageWindowChanges,
  mergeStageFolds,
  type StageFileItem,
  type StageItem,
  type StageLineRange,
  type StageMark,
  type StagePane,
  type StagePaneIndex,
  type StageRows,
  type StageSnapshot,
  type StageWindowControls,
} from "@t3tools/contracts/stage";

import { sameData } from "../state/sameData.ts";

export type StageControlBindings = {
  -readonly [K in keyof StageWindowControls]?: {
    get: () => StageWindowControls[K];
    set: (value: NonNullable<StageWindowControls[K]>) => void;
  };
};

export function createStageWindowControls(windowId: string) {
  let previousRevision: number | undefined;
  const bindings: StageControlBindings = {};
  return {
    bindings,
    report() {
      return {
        windowId,
        detailsVisible: bindings.detailsVisible?.get(),
        composerVisible: bindings.composerVisible?.get(),
        captions: bindings.captions?.get(),
      };
    },
    receive(snapshot: StageSnapshot, onCall: boolean) {
      const since = previousRevision;
      previousRevision = snapshot.revision;
      if (since === undefined) return;
      const changes = stageWindowChanges(snapshot, windowId, onCall, since);
      const apply = <K extends keyof StageWindowControls>(key: K) => {
        const control = bindings[key];
        const value = changes[key];
        if (value !== undefined && control?.get() !== undefined) control.set(value);
      };
      apply("detailsVisible");
      apply("composerVisible");
      apply("captions");
    },
  };
}

export type StageChange = Partial<
  Pick<
    StageSnapshot,
    | "layout"
    | "activePane"
    | "panes"
    | "selection"
    | "chatWidthPct"
    | "rows"
    | "scale"
    | "columnRatios"
    | "rowRatios"
  >
>;

export function matchesStageArrangement(snapshot: StageSnapshot, change: StageChange): boolean {
  return (
    (change.layout === undefined || snapshot.layout === change.layout) &&
    (change.activePane === undefined || snapshot.activePane === change.activePane) &&
    (change.chatWidthPct === undefined ||
      (snapshot.chatWidthPct ?? null) === change.chatWidthPct) &&
    (change.rows === undefined || (snapshot.rows ?? 1) === change.rows) &&
    (change.scale === undefined || (snapshot.scale ?? 1) === change.scale) &&
    (change.columnRatios === undefined || sameData(snapshot.columnRatios, change.columnRatios)) &&
    (change.rowRatios === undefined || sameData(snapshot.rowRatios, change.rowRatios)) &&
    (change.panes === undefined || sameData(snapshot.panes, change.panes))
  );
}

export function sameStageArrangement(previous: StageSnapshot, next: StageSnapshot): boolean {
  return (
    matchesStageArrangement(previous, {
      ...next,
      rows: next.rows ?? 1,
      chatWidthPct: next.chatWidthPct ?? null,
      scale: next.scale ?? 1,
    }) &&
    (next.columnRatios !== undefined || previous.columnRatios === undefined) &&
    (next.rowRatios !== undefined || previous.rowRatios === undefined)
  );
}

const unscaled = (panes: readonly StagePane[]) => panes.map(({ scale: _scale, ...pane }) => pane);

/** Whether a change has only sized the Stage or its panes, which is nothing new to look at. */
export function onlySizesStage(previous: StageSnapshot, next: StageSnapshot): boolean {
  const { layout, activePane, panes } = next;
  return matchesStageArrangement(
    { ...previous, panes: unscaled(previous.panes) },
    { layout, activePane, panes: unscaled(panes) },
  );
}

const marksOf = (item: StageItem) => {
  if (item.kind === "file") return [item.highlight, item.highlights, item.dimOthers];
  return item.kind === "diagram" ? [item.highlightNodes] : [];
};
const unmarked = ({ panes, ...stage }: StageSnapshot): StageSnapshot => ({
  ...stage,
  panes: panes.map((pane) => ({
    ...pane,
    items: pane.items.map((item) => ({
      ...item,
      ...(item.kind === "file" && {
        highlight: undefined,
        highlights: undefined,
        dimOthers: undefined,
      }),
      ...(item.kind === "diagram" && { highlightNodes: undefined }),
    })),
  })),
});

/** Whether a change has at most taken marks away, as the end of a presentation does. */
function onlyUnmarksStage(previous: StageSnapshot, next: StageSnapshot): boolean {
  if (!onlySizesStage(unmarked(previous), unmarked(next))) return false;
  const before = new Map(
    previous.panes.flatMap(({ items }) => items.map((item) => [item.id, marksOf(item)] as const)),
  );
  return next.panes.every(({ items }) =>
    items.every((item) => {
      const marks = marksOf(item);
      return marks.every((mark) => mark === undefined) || sameData(marks, before.get(item.id));
    }),
  );
}

/**
 * Whether the Stage is in view after a change, where it covers the chat. `last` is null when the
 * window has just come to the thread. One that the user opens shows its messages. One that their
 * call has moved to shows what is on its Stage.
 */
export function opensStage(
  last: StageSnapshot | null,
  next: StageSnapshot,
  { wasOpen, isCallArriving }: { readonly wasOpen: boolean; readonly isCallArriving?: boolean },
): boolean {
  if (last === null) return wasOpen || (isCallArriving === true && next.layout !== "chat");
  if (onlyUnmarksStage(last, next)) return wasOpen;
  return next.layout === "chat" ? last.layout === "chat" && wasOpen : true;
}

export function isStageWorkspacePath(path: string): boolean {
  return (
    path.length > 0 &&
    !path.includes("\0") &&
    !/^(?:[A-Za-z]:|[/\\]|~[/\\])/.test(path) &&
    !path.split(/[/\\]/).includes("..")
  );
}

/** How many panes fit side by side. */
export function resolveMaxStageColumns(viewportWidth: number, chatHidden: boolean): number {
  if (viewportWidth < 980) return 1;
  if (chatHidden) return viewportWidth >= 1440 ? 4 : viewportWidth >= 1280 ? 3 : 2;
  return viewportWidth >= 2200 ? 4 : viewportWidth >= 1600 ? 3 : 2;
}

/** How many panes are in view, and how they are arranged. A single column never has two rows. */
export function resolveStageGrid(
  { panes, rows }: Pick<StageSnapshot, "panes" | "rows">,
  maxColumns: number,
): { readonly visible: number; readonly columns: number; readonly rows: StageRows } {
  const shownRows = maxColumns === 1 || panes.length < 2 ? 1 : (rows ?? 1);
  const visible = Math.min(panes.length, maxColumns * shownRows);
  return { visible, ...stageTracks(visible, shownRows) };
}

/** Fill the longer rows first. Each row’s last cell spans any unused columns. */
export function stageGridCells(count: number, rows: number) {
  const lengths = Array.from(
    { length: rows },
    (_, row) => Math.floor(count / rows) + Number(row < count % rows),
  );
  return {
    cells: lengths.flatMap((length, row) =>
      Array.from({ length }, (_, column) => ({ row, column, last: column === length - 1 })),
    ),
    lengths,
  };
}

/** The chat's share of a split Stage, or null to keep the width the panel has on its own. */
export function resolveStageChatWidthPct(stage: StageSnapshot): number | null {
  return (
    stage.chatWidthPct ?? (stage.panes.length >= 2 ? STAGE_CHAT_WIDTH_PCT.multiplePanes : null)
  );
}

export function stageFileRanges({
  highlight,
  highlights,
}: Pick<StageFileItem, "highlight" | "highlights">): readonly StageMark[] {
  return highlights ?? (highlight ? [highlight] : []);
}

/**
 * What of a file item can be shown on the lines a client has loaded: the marks on them, and the line
 * to start at. A file past the read limit is loaded in part, which can end within a line, and a mark
 * after that part belongs to no line of it, least of all the last. `missing` tells when there is one,
 * for the client to say so.
 */
export function loadedStageFile(
  item: Pick<StageFileItem, "highlight" | "highlights" | "reveal">,
  { lines, truncated }: { readonly lines: readonly string[]; readonly truncated: boolean },
): {
  readonly marks: readonly StageMark[];
  readonly line: number | null;
  readonly missing: boolean;
} {
  const marks = stageFileRanges(item);
  const line = item.reveal?.line ?? item.highlight?.startLine ?? null;
  const lineCount = lines.length;
  /** The column after the loaded part of the last line. */
  const cut = truncated ? (lines.at(-1)?.length ?? 0) + 1 : Infinity;
  const isPastCut = ({ endLine, endColumn }: StageMark) =>
    endLine > lineCount || (endLine === lineCount && (endColumn ?? 2) > cut);
  const loadedPart = (mark: StageMark): StageMark | null => {
    const { startLine, startColumn = 1, text } = mark;
    if (startLine > lineCount || (startLine === lineCount && startColumn >= cut)) return null;
    if (!isPastCut(mark)) return mark;
    if (!truncated || text === undefined) return { ...mark, endLine: lineCount, text: undefined };
    const quoted = text.split("\n").slice(0, lineCount - startLine + 1);
    const start = startLine === lineCount ? startColumn : 1;
    quoted.push(quoted.pop()!.slice(0, cut - start));
    return { ...mark, endLine: lineCount, endColumn: cut, text: quoted.join("\n") };
  };
  return {
    marks: marks.flatMap((mark) => loadedPart(mark) ?? []),
    line: truncated && line !== null && line > lineCount ? null : line,
    missing: truncated && marks.some(isPastCut),
  };
}

/**
 * The part of a line that a mark quotes, as offsets into it. Null for a mark of whole lines, and for
 * a line that has changed since the server found the quote there: a client then marks the line.
 */
export function stageQuoteOnLine(
  { startLine, endLine, text, startColumn, endColumn }: StageMark,
  line: number,
  shown: string,
): { readonly start: number; readonly end: number } | null {
  if (text === undefined || startColumn === undefined || endColumn === undefined) return null;
  const start = line === startLine ? startColumn - 1 : 0;
  const end = line === endLine ? endColumn - 1 : shown.length;
  return shown.slice(start, end) === text.split("\n")[line - startLine] ? { start, end } : null;
}

export function focusedStagePane(stage: StageSnapshot): StagePane | undefined {
  return stage.panes.find(({ paneIndex }) => paneIndex === stage.activePane);
}

export function focusStageItem(stage: StageSnapshot, itemId: string): StageChange {
  const pane = stage.panes.find(({ items }) => items.some(({ id }) => id === itemId));
  if (!pane) return {};
  return {
    activePane: pane.paneIndex,
    panes: stage.panes.map((entry) => (entry === pane ? { ...pane, activeItemId: itemId } : entry)),
  };
}

export function replaceStagePaneItems(pane: StagePane, items: readonly StageItem[]): StagePane {
  const kept = items.slice(-STAGE_MAX_PANE_ITEMS);
  const oldIndex = Math.max(
    0,
    pane.items.findIndex(({ id }) => id === pane.activeItemId),
  );
  return {
    ...pane,
    items: kept,
    activeItemId: kept.some(({ id }) => id === pane.activeItemId)
      ? pane.activeItemId
      : (kept[Math.min(oldIndex, kept.length - 1)]?.id ?? null),
  };
}

export function settleStagePanes(
  stage: StageSnapshot,
  panes: readonly StagePane[],
  focused: StagePaneIndex,
): StageChange {
  const open = panes.filter(({ items }) => items.length > 0);
  const position = Math.max(
    0,
    open.findLastIndex(({ paneIndex }) => paneIndex <= focused),
  );
  return {
    layout: open.length === 0 ? "chat" : stage.layout,
    // As on the server, whose answer would otherwise drop what is opened before it arrives.
    ...(open.length === 0
      ? { rows: 1 as const, columnRatios: undefined, rowRatios: undefined }
      : {}),
    activePane: (position + 1) as StagePaneIndex,
    panes: open.map((pane, index) => ({ ...pane, paneIndex: (index + 1) as StagePaneIndex })),
  };
}

/** Moves a tab into a pane of its own, adding a row when necessary. */
export function splitStageItem(
  stage: StageSnapshot,
  itemId: string,
  maxColumns: number,
): StageChange {
  if (stage.panes.length >= STAGE_MAX_PANES) return {};
  const source = stage.panes.find(({ items }) => items.some(({ id }) => id === itemId));
  const item = source?.items.find(({ id }) => id === itemId);
  if (!source || !item || source.items.length < 2) return {};
  const paneIndex = (stage.panes.length + 1) as StagePaneIndex;
  return {
    activePane: paneIndex,
    rows: Math.min(
      STAGE_MAX_ROWS,
      Math.max(stage.rows ?? 1, Math.ceil(paneIndex / maxColumns)),
    ) as StageRows,
    panes: [
      ...stage.panes.map((pane) =>
        pane === source
          ? replaceStagePaneItems(
              pane,
              pane.items.filter(({ id }) => id !== itemId),
            )
          : pane,
      ),
      { paneIndex, activeItemId: itemId, items: [item] },
    ],
  };
}

/**
 * Zooms the whole Stage, whose panes then all have one size again, or with `paneIndex` that pane
 * alone. Without a scale the pane goes back to the Stage's.
 */
export function zoomStage(stage: StageSnapshot, scale: number): StageChange;
export function zoomStage(
  stage: StageSnapshot,
  scale: number | undefined,
  paneIndex: StagePaneIndex,
): StageChange;
export function zoomStage(
  stage: StageSnapshot,
  scale: number | undefined,
  paneIndex?: StagePaneIndex,
): StageChange {
  if (paneIndex === undefined) {
    const wasMixed = stage.panes.some((pane) => pane.scale !== undefined);
    return { scale: scale ?? 1, ...(wasMixed ? { panes: unscaled(stage.panes) } : {}) };
  }
  return {
    panes: stage.panes.flatMap((pane) => {
      if (pane.paneIndex !== paneIndex) return [pane];
      return unscaled([pane]).map((rest) => (scale === undefined ? rest : { ...rest, scale }));
    }),
  };
}

export function expandStageFold(stage: StageSnapshot, path: string, line: number): StageChange {
  return {
    panes: stage.panes.map((pane) => ({
      ...pane,
      items: pane.items.map((item) => {
        if (item.kind !== "file" || item.path !== path || !item.foldedRanges) return item;
        const { foldedRanges, ...file } = item;
        const remaining = mergeStageFolds(foldedRanges).filter((range) => range.startLine !== line);
        return remaining.length ? { ...file, foldedRanges: remaining } : file;
      }),
    })),
  };
}

/** One virtual row for each folded interval. No index proportional to file length. */
export function foldedStageLines(count: number, ranges: readonly StageLineRange[]) {
  const folds = mergeStageFolds(ranges)
    .filter((range) => range.startLine <= count)
    .map((range) => ({ startLine: range.startLine, endLine: Math.min(count, range.endLine) }));
  const hidden = folds.reduce((n, range) => n + range.endLine - range.startLine, 0);
  return {
    folds,
    count: count - hidden,
    lineAt(row: number) {
      let line = row + 1;
      for (const fold of folds) {
        if (line <= fold.startLine) break;
        line += fold.endLine - fold.startLine;
      }
      return line;
    },
    rowAt(line: number) {
      return (
        line -
        1 -
        folds.reduce((n, fold) => n + Math.max(0, Math.min(line, fold.endLine) - fold.startLine), 0)
      );
    },
  };
}
