import {
  STAGE_MAX_PANE_ITEMS,
  STAGE_MAX_PANES,
  type StageFileItem,
  type StageItem,
  type StageLineRange,
  type StagePane,
  type StagePaneIndex,
  type StageRows,
  type StageSnapshot,
} from "@t3tools/contracts/stage";

import { sameData } from "../state/sameData.ts";

export type StageChange = Partial<
  Pick<StageSnapshot, "layout" | "activePane" | "panes" | "selection" | "chatWidthPct" | "rows">
>;

export function matchesStageArrangement(snapshot: StageSnapshot, change: StageChange): boolean {
  return (
    (change.layout === undefined || snapshot.layout === change.layout) &&
    (change.activePane === undefined || snapshot.activePane === change.activePane) &&
    (change.chatWidthPct === undefined ||
      (snapshot.chatWidthPct ?? null) === change.chatWidthPct) &&
    (change.rows === undefined || (snapshot.rows ?? 1) === change.rows) &&
    (change.panes === undefined || sameData(snapshot.panes, change.panes))
  );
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
  return { visible, columns: Math.max(1, Math.ceil(visible / shownRows)), rows: shownRows };
}

/** The chat's share while two or more panes sit beside it and nobody has chosen one. */
const SPLIT_CHAT_WIDTH_PCT = 35;

/** The chat's share of a split Stage, or null to keep the width the panel has on its own. */
export function resolveStageChatWidthPct(stage: StageSnapshot): number | null {
  return stage.chatWidthPct ?? (stage.panes.length >= 2 ? SPLIT_CHAT_WIDTH_PCT : null);
}

export function stageFileRanges({
  highlight,
  highlights,
}: Pick<StageFileItem, "highlight" | "highlights">): readonly StageLineRange[] {
  return highlights ?? (highlight ? [highlight] : []);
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
    ...(open.length === 0 ? { rows: 1 as const } : {}),
    activePane: (position + 1) as StagePaneIndex,
    panes: open.map((pane, index) => ({ ...pane, paneIndex: (index + 1) as StagePaneIndex })),
  };
}

/** Moves a tab into a pane of its own, in a second row once the first has no room for it. */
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
    ...(paneIndex > maxColumns ? { rows: 2 as const } : {}),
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

export function expandStageFold(stage: StageSnapshot, path: string, line: number): StageChange {
  return {
    panes: stage.panes.map((pane) => ({
      ...pane,
      items: pane.items.map((item) => {
        if (item.kind !== "file" || item.path !== path || !item.foldedRanges) return item;
        const { foldedRanges, ...file } = item;
        const remaining = foldedRanges.filter((range) => range.startLine !== line);
        return remaining.length ? { ...file, foldedRanges: remaining } : file;
      }),
    })),
  };
}

/** One virtual row for each folded interval. No index proportional to file length. */
export function foldedStageLines(count: number, ranges: readonly StageLineRange[]) {
  const folds = ranges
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
